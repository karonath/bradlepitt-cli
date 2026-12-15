import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type NativeAudioSourceMode = 'both' | 'mic' | 'system';

export interface NativeTranscriptEvent {
  type: 'ready' | 'partial' | 'final' | 'warning' | 'error';
  source?: 'mic' | 'system';
  speaker?: string;
  text?: string;
  message?: string;
}

const HELPER_VERSION = 'v3';

const INFO_PLIST_XML = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>local.bradlepitt.audiohelper</string>
  <key>CFBundleName</key>
  <string>BradAudioHelper</string>
  <key>CFBundleExecutable</key>
  <string>BradAudioHelper</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>BradLePiTt capture le microphone en 100 % local pour transcrire vos réunions en présentiel et votre voix (aucun audio n’est envoyé sur Internet).</string>
  <key>NSSpeechRecognitionUsageDescription</key>
  <string>BradLePiTt utilise la reconnaissance vocale Apple sur appareil (On-Device) pour transcrire vos réunions en local.</string>
  <key>NSScreenCaptureUsageDescription</key>
  <string>BradLePiTt capture uniquement l’audio système (Teams, Google Meet, Zoom) en 100 % local pour transcrire vos réunions même avec un casque.</string>
</dict>
</plist>
`;

/**
 * Helper natif macOS (Objective-C ARC) compilé une seule fois sur la machine :
 * - Micro (AVAudioEngine) -> voix utilisateur + salle en présentiel ("Moi / Salle")
 * - Audio système (ScreenCaptureKit SCStream capturesAudio=YES) -> Teams / Google Meet / Zoom même au casque ("Interlocuteurs")
 * - Reconnaissance 100 % sur appareil (SFSpeechRecognizer requiresOnDeviceRecognition=YES), ZERO audio cloud.
 * - Rotation automatique toutes les 45s pour éviter la limite de 60s de SFSpeechRecognizer.
 */
const HELPER_OBJC_SOURCE = `
#import <Foundation/Foundation.h>
#import <AVFoundation/AVFoundation.h>
#import <Speech/Speech.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <CoreMedia/CoreMedia.h>

static FILE *gOutFile = NULL;

static void emitJson(NSDictionary *dict) {
  @synchronized ([NSNull null]) {
    NSError *err = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:dict options:0 error:&err];
    if (data && !err) {
      NSString *line = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
      if (gOutFile) {
        fprintf(gOutFile, "%s\\n", line.UTF8String);
        fflush(gOutFile);
      } else {
        printf("%s\\n", line.UTF8String);
        fflush(stdout);
      }
    }
  }
}

@interface OnDeviceChannel : NSObject
@property (nonatomic, copy) NSString *sourceId;
@property (nonatomic, copy) NSString *speakerLabel;
@property (nonatomic, strong) SFSpeechRecognizer *recognizer;
@property (nonatomic, strong) SFSpeechAudioBufferRecognitionRequest *request;
@property (nonatomic, strong) SFSpeechRecognitionTask *task;
@property (nonatomic, copy) NSString *lastTranscript;
@property (nonatomic, assign) BOOL active;
@property (nonatomic, assign) BOOL fallbackWithoutOnDeviceFlag;
@property (nonatomic, strong) NSTimer *rotateTimer;
@property (nonatomic, strong) NSTimer *silenceTimer;
- (instancetype)initWithLocale:(NSString *)localeId source:(NSString *)src speaker:(NSString *)speaker;
- (void)start;
- (void)appendAudioBuffer:(AVAudioPCMBuffer *)buffer;
- (void)appendSampleBuffer:(CMSampleBufferRef)sampleBuffer;
- (void)stop;
@end

@implementation OnDeviceChannel

- (instancetype)initWithLocale:(NSString *)localeId source:(NSString *)src speaker:(NSString *)speaker {
  self = [super init];
  if (self) {
    _sourceId = [src copy];
    _speakerLabel = [speaker copy];
    _recognizer = [[SFSpeechRecognizer alloc] initWithLocale:[NSLocale localeWithLocaleIdentifier:localeId]];
    _lastTranscript = @"";
    _fallbackWithoutOnDeviceFlag = NO;
  }
  return self;
}

- (void)start {
  if (!self.recognizer || !self.recognizer.isAvailable) {
    emitJson(@{@"type": @"warning", @"source": self.sourceId, @"message": @"Reconnaissance vocale Apple indisponible — vérifie Réglages Système -> Clavier -> Dictée (activer Dictée Français)."});
    return;
  }
  self.active = YES;
  [self openNewRecognitionTask];
  dispatch_async(dispatch_get_main_queue(), ^{
    self.rotateTimer = [NSTimer scheduledTimerWithTimeInterval:42.0 repeats:YES block:^(NSTimer * _Nonnull timer) {
      if (self.active) {
        [self rotateTask];
      }
    }];
  });
}

- (void)scheduleSilenceCommit {
  dispatch_async(dispatch_get_main_queue(), ^{
    [self.silenceTimer invalidate];
    self.silenceTimer = [NSTimer scheduledTimerWithTimeInterval:2.2 repeats:NO block:^(NSTimer * _Nonnull timer) {
      if (self.active && self.lastTranscript.length > 0) {
        [self rotateTask];
      }
    }];
  });
}

- (void)openNewRecognitionTask {
  @synchronized (self) {
    self.lastTranscript = @"";
    SFSpeechAudioBufferRecognitionRequest *req = [[SFSpeechAudioBufferRecognitionRequest alloc] init];
    req.shouldReportPartialResults = YES;
    if (@available(macOS 10.15, *)) {
      if (self.recognizer.supportsOnDeviceRecognition && !self.fallbackWithoutOnDeviceFlag) {
        req.requiresOnDeviceRecognition = YES;
      }
    }
    if (@available(macOS 13.0, *)) {
      req.addsPunctuation = YES;
    }
    self.request = req;

    __weak typeof(self) weakSelf = self;
    self.task = [self.recognizer recognitionTaskWithRequest:req resultHandler:^(SFSpeechRecognitionResult * _Nullable result, NSError * _Nullable error) {
      __strong typeof(self) strongSelf = weakSelf;
      if (!strongSelf) return;
      if (result) {
        NSString *text = [result.bestTranscription.formattedString stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
        if (text.length > 0) {
          strongSelf.lastTranscript = text;
          emitJson(@{
            @"type": result.isFinal ? @"final" : @"partial",
            @"source": strongSelf.sourceId,
            @"speaker": strongSelf.speakerLabel,
            @"text": text
          });
          if (result.isFinal) {
            strongSelf.lastTranscript = @"";
          } else {
            [strongSelf scheduleSilenceCommit];
          }
        }
      }
      if (error && strongSelf.active) {
        NSString *errMsg = error.localizedDescription ?: @"Erreur reconnaissance vocale";
        NSString *prev = strongSelf.lastTranscript;
        if (prev.length > 0) {
          emitJson(@{
            @"type": @"final",
            @"source": strongSelf.sourceId,
            @"speaker": strongSelf.speakerLabel,
            @"text": prev
          });
          strongSelf.lastTranscript = @"";
        }
        // Ignore les codes normaux d'annulation (216 / 203 / 1110 = no speech detected)
        if (error.code != 216 && error.code != 203 && error.code != 1110) {
          emitJson(@{
            @"type": @"warning",
            @"source": strongSelf.sourceId,
            @"message": [NSString stringWithFormat:@"ASR macOS (%ld) : %@", (long)error.code, errMsg]
          });
        }
        // Si la tâche s'est terminée sur erreur/silence, rouvre proprement une écoute fraîche
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.35 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
          if (strongSelf.active && strongSelf.task == nil) {
            [strongSelf openNewRecognitionTask];
          }
        });
      }
    }];
  }
}

- (void)rotateTask {
  @synchronized (self) {
    [self.silenceTimer invalidate];
    self.silenceTimer = nil;
    NSString *pending = self.lastTranscript;
    if (pending.length > 0) {
      emitJson(@{
        @"type": @"final",
        @"source": self.sourceId,
        @"speaker": self.speakerLabel,
        @"text": pending
      });
      self.lastTranscript = @"";
    }
    [self.request endAudio];
    [self.task cancel];
    self.task = nil;
    self.request = nil;
    if (self.active) {
      [self openNewRecognitionTask];
    }
  }
}

- (void)appendAudioBuffer:(AVAudioPCMBuffer *)buffer {
  @synchronized (self) {
    if (self.active && self.request) {
      [self.request appendAudioPCMBuffer:buffer];
    }
  }
}

- (void)appendSampleBuffer:(CMSampleBufferRef)sampleBuffer {
  @synchronized (self) {
    if (self.active && self.request) {
      [self.request appendAudioSampleBuffer:sampleBuffer];
    }
  }
}

- (void)stop {
  @synchronized (self) {
    self.active = NO;
    [self.rotateTimer invalidate];
    self.rotateTimer = nil;
    [self.silenceTimer invalidate];
    self.silenceTimer = nil;
    if (self.lastTranscript.length > 0) {
      emitJson(@{
        @"type": @"final",
        @"source": self.sourceId,
        @"speaker": self.speakerLabel,
        @"text": self.lastTranscript
      });
      self.lastTranscript = @"";
    }
    [self.request endAudio];
    [self.task finish];
    self.task = nil;
    self.request = nil;
  }
}

@end

@interface SystemAudioReceiver : NSObject <SCStreamOutput, SCStreamDelegate>
@property (nonatomic, strong) OnDeviceChannel *channel;
@end

@implementation SystemAudioReceiver
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer ofType:(SCStreamOutputType)type {
  if (type == SCStreamOutputTypeAudio && CMSampleBufferDataIsReady(sampleBuffer)) {
    [self.channel appendSampleBuffer:sampleBuffer];
  }
}
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
  if (error) {
    emitJson(@{@"type": @"warning", @"source": @"system", @"message": error.localizedDescription ?: @"Flux audio système interrompu."});
  }
}
@end

static AVAudioEngine *gMicEngine = nil;
static OnDeviceChannel *gMicChannel = nil;
static OnDeviceChannel *gSysChannel = nil;
static SCStream *gSysStream = nil;
static SystemAudioReceiver *gSysReceiver = nil;

static void startMicCapture(NSString *localeId) {
  [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL granted) {
    if (!granted) {
      emitJson(@{@"type": @"warning", @"source": @"mic", @"message": @"Autorisation Microphone refusée dans Réglages Système -> Confidentialité -> Microphone."});
      return;
    }
    dispatch_async(dispatch_get_main_queue(), ^{
      gMicChannel = [[OnDeviceChannel alloc] initWithLocale:localeId source:@"mic" speaker:@"Moi / Salle"];
      [gMicChannel start];
      gMicEngine = [[AVAudioEngine alloc] init];
      AVAudioInputNode *input = gMicEngine.inputNode;
      AVAudioFormat *fmt = [input outputFormatForBus:0];
      if (!fmt || fmt.sampleRate <= 0) {
        emitJson(@{@"type": @"warning", @"source": @"mic", @"message": @"Aucun microphone actif détecté sur ce Mac."});
        return;
      }
      [input installTapOnBus:0 bufferSize:2048 format:fmt block:^(AVAudioPCMBuffer * _Nonnull buffer, AVAudioTime * _Nonnull when) {
        [gMicChannel appendAudioBuffer:buffer];
      }];
      NSError *err = nil;
      if (![gMicEngine startAndReturnError:&err]) {
        emitJson(@{@"type": @"warning", @"source": @"mic", @"message": err.localizedDescription ?: @"Impossible de démarrer le micro."});
        return;
      }
      emitJson(@{@"type": @"ready", @"source": @"mic", @"message": @"Micro actif (présentiel + voix)"});
    });
  }];
}

static void startSystemAudioCapture(NSString *localeId) {
  if (@available(macOS 13.0, *)) {
    [SCShareableContent getShareableContentWithCompletionHandler:^(SCShareableContent * _Nullable content, NSError * _Nullable error) {
      if (error || !content || content.displays.count == 0) {
        emitJson(@{
          @"type": @"warning",
          @"source": @"system",
          @"message": @"Audio système (Teams/Meet) en attente d’autorisation dans Réglages Système -> Confidentialité -> Enregistrement de l’écran et de l’audio système."
        });
        return;
      }
      SCDisplay *display = content.displays.firstObject;
      SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:display excludingWindows:@[]];
      SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
      cfg.capturesAudio = YES;
      cfg.excludesCurrentProcessAudio = YES;
      cfg.sampleRate = 16000;
      cfg.channelCount = 1;
      cfg.width = 2;
      cfg.height = 2;
      cfg.minimumFrameInterval = CMTimeMake(1, 1);

      gSysChannel = [[OnDeviceChannel alloc] initWithLocale:localeId source:@"system" speaker:@"Interlocuteurs (Teams/Meet)"];
      [gSysChannel start];
      gSysReceiver = [[SystemAudioReceiver alloc] init];
      gSysReceiver.channel = gSysChannel;

      gSysStream = [[SCStream alloc] initWithFilter:filter configuration:cfg delegate:gSysReceiver];
      NSError *addErr = nil;
      dispatch_queue_t q = dispatch_queue_create("local.bradlepitt.sysaudio", DISPATCH_QUEUE_SERIAL);
      [gSysStream addStreamOutput:gSysReceiver type:SCStreamOutputTypeAudio sampleHandlerQueue:q error:&addErr];
      if (addErr) {
        emitJson(@{@"type": @"warning", @"source": @"system", @"message": addErr.localizedDescription ?: @"Erreur ajout flux audio système."});
        return;
      }
      [gSysStream startCaptureWithCompletionHandler:^(NSError * _Nullable startErr) {
        if (startErr) {
          emitJson(@{@"type": @"warning", @"source": @"system", @"message": startErr.localizedDescription ?: @"Impossible de capturer l’audio système."});
        } else {
          emitJson(@{@"type": @"ready", @"source": @"system", @"message": @"Audio système actif (Teams / Google Meet / Zoom)"});
        }
      }];
    }];
  } else {
    emitJson(@{@"type": @"warning", @"source": @"system", @"message": @"Capture audio système native requiert macOS 13+."});
  }
}

static void handleShutdown(int sig) {
  (void)sig;
  if (gMicEngine) [gMicEngine stop];
  if (gMicChannel) [gMicChannel stop];
  if (gSysChannel) [gSysChannel stop];
  exit(0);
}

int main(int argc, const char * argv[]) {
  @autoreleasepool {
    signal(SIGTERM, handleShutdown);
    signal(SIGINT, handleShutdown);

    NSString *mode = @"both";
    NSString *localeId = @"fr-FR";
    NSString *outPath = nil;
    NSString *pidPath = nil;
    for (int i = 1; i < argc - 1; i++) {
      if (strcmp(argv[i], "--mode") == 0) mode = [NSString stringWithUTF8String:argv[i + 1]];
      if (strcmp(argv[i], "--lang") == 0) localeId = [NSString stringWithUTF8String:argv[i + 1]];
      if (strcmp(argv[i], "--out") == 0) outPath = [NSString stringWithUTF8String:argv[i + 1]];
      if (strcmp(argv[i], "--pidfile") == 0) pidPath = [NSString stringWithUTF8String:argv[i + 1]];
    }

    if (outPath) {
      gOutFile = fopen(outPath.UTF8String, "a");
    }
    if (pidPath) {
      FILE *pf = fopen(pidPath.UTF8String, "w");
      if (pf) {
        fprintf(pf, "%d\\n", getpid());
        fclose(pf);
      }
    }

    emitJson(@{@"type": @"ready", @"source": @"mic", @"message": @"Module audio macOS démarré — vérification des permissions…"});

    [SFSpeechRecognizer requestAuthorization:^(SFSpeechRecognizerAuthorizationStatus status) {
      if (status != SFSpeechRecognizerAuthorizationStatusAuthorized) {
        emitJson(@{
          @"type": @"error",
          @"message": @"Autorisation Reconnaissance vocale refusée (Réglages Système -> Confidentialité -> Reconnaissance vocale -> BradAudioHelper)."
        });
        exit(2);
      }
      if ([mode isEqualToString:@"both"] || [mode isEqualToString:@"mic"]) {
        startMicCapture(localeId);
      }
      if ([mode isEqualToString:@"both"] || [mode isEqualToString:@"system"]) {
        startSystemAudioCapture(localeId);
      }
    }];

    [[NSRunLoop mainRunLoop] run];
  }
  return 0;
}
`;

function pickWorkingMacSdk(): string | null {
  const sdkRoot = '/Library/Developer/CommandLineTools/SDKs';
  if (fs.existsSync(sdkRoot)) {
    const entries = fs
      .readdirSync(sdkRoot)
      .filter((e) => /^MacOSX\d+\.\d+\.sdk$/.test(e))
      .sort()
      .reverse();
    // Évite les SDK beta incompatibles (ex. 27.0 sur CLT 26.x) en vérifiant les versions stables d'abord
    const preferred = [
      ...entries.filter((e) => !e.startsWith('MacOSX27')),
      ...entries.filter((e) => e.startsWith('MacOSX27')),
    ];
    for (const entry of preferred) {
      const candidate = path.join(sdkRoot, entry);
      if (fs.existsSync(path.join(candidate, 'System/Library/Frameworks/ScreenCaptureKit.framework'))) {
        return candidate;
      }
    }
  }
  try {
    return execFileSync('xcrun', ['--show-sdk-path'], { encoding: 'utf8' }).trim() || null;
  } catch {
    return null;
  }
}

export class NativeMacAudioTranscriber {
  private readonly stateDir: string;
  private child: ChildProcess | null = null;
  private helperPid: number | null = null;
  private tailTimer: ReturnType<typeof setInterval> | null = null;
  private activeOutFile: string | null = null;
  private activePidFile: string | null = null;
  private readOffset = 0;
  private activeMeetingId: string | null = null;
  private activeMode: NativeAudioSourceMode = 'both';
  private compiledBinPath: string | null = null;
  private lastWarnings: string[] = [];

  constructor(stateDir?: string) {
    this.stateDir = stateDir ? path.resolve(stateDir) : path.join(process.cwd(), 'state');
  }

  isMacPlatform(): boolean {
    return process.platform === 'darwin';
  }

  isRunning(): boolean {
    if (this.helperPid) {
      try {
        process.kill(this.helperPid, 0);
        return true;
      } catch {
        this.helperPid = null;
      }
    }
    return Boolean(this.child && !this.child.killed);
  }

  getActiveInfo(): {
    running: boolean;
    meetingId: string | null;
    sourceMode: NativeAudioSourceMode;
    warnings: string[];
    supported: boolean;
  } {
    return {
      running: this.isRunning(),
      meetingId: this.activeMeetingId,
      sourceMode: this.activeMode,
      warnings: [...this.lastWarnings],
      supported: this.isMacPlatform(),
    };
  }

  ensureCompiled(): string {
    if (!this.isMacPlatform()) {
      throw new Error('La capture audio native Apple Silicon est disponible uniquement sur macOS.');
    }
    const appDir = path.join(this.stateDir, 'native', 'BradAudioHelper.app');
    const contentsDir = path.join(appDir, 'Contents');
    const macOsDir = path.join(contentsDir, 'MacOS');
    const binPath = path.join(macOsDir, 'BradAudioHelper');
    const verFile = path.join(contentsDir, '.version');

    if (
      fs.existsSync(binPath) &&
      fs.existsSync(verFile) &&
      fs.readFileSync(verFile, 'utf8').trim() === HELPER_VERSION
    ) {
      this.compiledBinPath = binPath;
      return binPath;
    }

    fs.mkdirSync(macOsDir, { recursive: true, mode: 0o700 });
    const plistPath = path.join(contentsDir, 'Info.plist');
    fs.writeFileSync(plistPath, INFO_PLIST_XML, 'utf8');
    const srcPath = path.join(contentsDir, 'BradAudioHelper.m');
    fs.writeFileSync(srcPath, HELPER_OBJC_SOURCE, 'utf8');

    const sdk = pickWorkingMacSdk();
    const args = [
      ...(sdk ? ['-isysroot', sdk] : []),
      '-x',
      'objective-c',
      '-fobjc-arc',
      '-O2',
      '-Wl,-sectcreate,__TEXT,__info_plist,' + plistPath,
      '-framework',
      'Foundation',
      '-framework',
      'AVFoundation',
      '-framework',
      'Speech',
      '-framework',
      'ScreenCaptureKit',
      '-framework',
      'CoreMedia',
      '-o',
      binPath,
      srcPath,
    ];

    execFileSync('clang', args, { stdio: 'pipe' });
    // Signature ad-hoc pour stabiliser les autorisations TCC macOS
    try {
      execFileSync('codesign', ['--force', '--sign', '-', appDir], { stdio: 'pipe' });
    } catch {
      // Non bloquant si codesign indisponible
    }
    fs.writeFileSync(verFile, HELPER_VERSION, 'utf8');
    this.compiledBinPath = binPath;
    return binPath;
  }

  start(options: {
    meetingId: string;
    sourceMode: NativeAudioSourceMode;
    lang?: string;
    onEvent: (ev: NativeTranscriptEvent) => void;
    onExit?: (code: number | null) => void;
  }): { binaryPath: string } {
    this.stop();
    const binPath = this.ensureCompiled();
    const appDir = path.join(this.stateDir, 'native', 'BradAudioHelper.app');
    const runDir = path.join(this.stateDir, 'native');
    const outFile = path.join(runDir, `stream-${options.meetingId}.ndjson`);
    const pidFile = path.join(runDir, `helper-${options.meetingId}.pid`);
    fs.writeFileSync(outFile, '', { mode: 0o600 });
    if (fs.existsSync(pidFile)) fs.unlinkSync(pidFile);

    this.activeMeetingId = options.meetingId;
    this.activeMode = options.sourceMode;
    this.activeOutFile = outFile;
    this.activePidFile = pidFile;
    this.readOffset = 0;
    this.lastWarnings = [];

    // Lancement via LaunchServices (`open -n -g -W -a BradAudioHelper.app`) pour que macOS TCC
    // utilise l'Info.plist de BradAudioHelper.app (évite le crash SIGABRT TCC lié au parent Node).
    const child = spawn(
      '/usr/bin/open',
      [
        '-n',
        '-g',
        '-W',
        '-a',
        appDir,
        '--args',
        '--mode',
        options.sourceMode,
        '--lang',
        options.lang ?? 'fr-FR',
        '--out',
        outFile,
        '--pidfile',
        pidFile,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    this.child = child;

    let partialBuf = '';
    const drainOutFile = () => {
      if (this.activePidFile && !this.helperPid && fs.existsSync(this.activePidFile)) {
        const rawPid = Number(fs.readFileSync(this.activePidFile, 'utf8').trim());
        if (Number.isInteger(rawPid) && rawPid > 1) this.helperPid = rawPid;
      }
      if (!this.activeOutFile || !fs.existsSync(this.activeOutFile)) return;
      try {
        const stat = fs.statSync(this.activeOutFile);
        if (stat.size <= this.readOffset) return;
        const fd = fs.openSync(this.activeOutFile, 'r');
        const len = stat.size - this.readOffset;
        const chunkBuf = Buffer.alloc(len);
        fs.readSync(fd, chunkBuf, 0, len, this.readOffset);
        fs.closeSync(fd);
        this.readOffset = stat.size;

        partialBuf += chunkBuf.toString('utf8');
        let nl = partialBuf.indexOf('\n');
        while (nl >= 0) {
          const line = partialBuf.slice(0, nl).trim();
          partialBuf = partialBuf.slice(nl + 1);
          if (line) {
            try {
              const ev = JSON.parse(line) as NativeTranscriptEvent;
              if ((ev.type === 'warning' || ev.type === 'error') && ev.message) {
                this.lastWarnings.push(ev.message);
              }
              options.onEvent(ev);
            } catch {
              // Ignore non-JSON line
            }
          }
          nl = partialBuf.indexOf('\n');
        }
      } catch {
        // Ignore transient read race
      }
    };

    this.tailTimer = setInterval(drainOutFile, 160);

    child.stderr.on('data', (chunk: Buffer) => {
      const msg = chunk.toString('utf8').trim();
      if (msg) {
        this.lastWarnings.push(msg.slice(0, 200));
      }
    });

    child.on('close', (code) => {
      drainOutFile();
      if (this.child === child) {
        if (this.tailTimer) {
          clearInterval(this.tailTimer);
          this.tailTimer = null;
        }
        this.child = null;
        this.helperPid = null;
        this.activeMeetingId = null;
      }
      options.onExit?.(code);
    });

    return { binaryPath: binPath };
  }

  stop(): void {
    if (this.tailTimer) {
      clearInterval(this.tailTimer);
      this.tailTimer = null;
    }
    if (this.activePidFile && fs.existsSync(this.activePidFile)) {
      const rawPid = Number(fs.readFileSync(this.activePidFile, 'utf8').trim());
      if (Number.isInteger(rawPid) && rawPid > 1) this.helperPid = rawPid;
    }
    if (this.helperPid) {
      try {
        process.kill(this.helperPid, 'SIGTERM');
      } catch {
        // Already exited
      }
      this.helperPid = null;
    }
    if (this.child && !this.child.killed) {
      try {
        this.child.kill('SIGTERM');
      } catch {
        // Ignore
      }
    }
    if (this.activeOutFile && fs.existsSync(this.activeOutFile)) {
      try {
        fs.unlinkSync(this.activeOutFile);
      } catch {
        // Ignore
      }
    }
    if (this.activePidFile && fs.existsSync(this.activePidFile)) {
      try {
        fs.unlinkSync(this.activePidFile);
      } catch {
        // Ignore
      }
    }
    this.child = null;
    this.activeMeetingId = null;
    this.activeOutFile = null;
    this.activePidFile = null;
    this.readOffset = 0;
  }

  isInstalled(): boolean {
    const binPath = path.join(
      this.stateDir,
      'native',
      'BradAudioHelper.app',
      'Contents',
      'MacOS',
      'BradAudioHelper',
    );
    return fs.existsSync(binPath);
  }

  uninstall(): { removed: boolean } {
    this.stop();
    const appDir = path.join(this.stateDir, 'native', 'BradAudioHelper.app');
    if (fs.existsSync(appDir)) {
      fs.rmSync(appDir, { recursive: true, force: true });
      this.compiledBinPath = null;
      return { removed: true };
    }
    return { removed: false };
  }
}
