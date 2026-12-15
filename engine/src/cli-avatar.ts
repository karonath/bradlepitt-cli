export type BradTerminalMood =
  | 'idle'
  | 'sarcastic'
  | 'wink'
  | 'celebrate'
  | 'error'
  | 'thinking'
  | 'blink';

export type BradTerminalTone = 'pro' | 'perso' | 'crisis' | 'error' | 'neutral';

/**
 * Option A — Avatar Braille Vector HD (28×28 sous-pixels sur grille 14×7)
 * Portrait vectoriel Braille HD (14×7) de BradLePiTt :
 * cercle pur + deux grands yeux verticaux expressifs (sans bouche).
 */
export const BRAD_BRAILLE_AVATARS: Record<BradTerminalMood, readonly string[]> = {
  idle: [
    '⠀⠀⢀⣠⠴⠒⠛⠛⠒⠦⣄⡀⠀⠀',
    '⠀⣰⠋⠀⠀⠀⠀⠀⠀⠀⠀⠙⣆⠀',
    '⢰⠃⠀⢠⣶⣦⠀⠀⣴⣶⡄⠀⠘⡆',
    '⣿⠀⠀⢸⣿⣿⠀⠀⣿⣿⡇⠀⠀⣿',
    '⠸⡄⠀⠘⠿⠟⠀⠀⠻⠿⠃⠀⢠⠇',
    '⠀⠹⣄⠀⠀⠀⠀⠀⠀⠀⠀⣠⠏⠀',
    '⠀⠀⠈⠙⠲⠤⣤⣤⠤⠖⠋⠁⠀⠀',
  ],
  sarcastic: [
    '⠀⠀⢀⣠⠴⠒⠛⠛⠒⠦⣄⡀⠀⠀',
    '⠀⣰⠋⠀⠀⠀⠀⠀⠀⠀⠀⠙⣆⠀',
    '⢰⠃⠀⢠⣄⠀⠀⠀⠀⣠⡄⠀⠘⡆',
    '⣿⠀⠀⢸⣿⣷⠀⠀⣾⣿⡇⠀⠀⣿',
    '⠸⡄⠀⠘⠿⠟⠀⠀⠻⠿⠃⠀⢠⠇',
    '⠀⠹⣄⠀⠀⠀⠀⠀⠀⠀⠀⣠⠏⠀',
    '⠀⠀⠈⠙⠲⠤⣤⣤⠤⠖⠋⠁⠀⠀',
  ],
  wink: [
    '⠀⠀⢀⣠⠴⠒⠛⠛⠒⠦⣄⡀⠀⠀',
    '⠀⣰⠋⠀⠀⠀⠀⠀⠀⠀⠀⠙⣆⠀',
    '⢰⠃⠀⠀⠀⠀⠀⠀⣴⣶⡄⠀⠘⡆',
    '⣿⠀⠀⢠⠞⢦⠀⠀⣿⣿⡇⠀⠀⣿',
    '⠸⡄⠀⠀⠀⠀⠀⠀⠻⠿⠃⠀⢠⠇',
    '⠀⠹⣄⠀⠀⠀⠀⠀⠀⠀⠀⣠⠏⠀',
    '⠀⠀⠈⠙⠲⠤⣤⣤⠤⠖⠋⠁⠀⠀',
  ],
  celebrate: [
    '⠀⠀⢀⣠⠴⠒⠛⠛⠒⠦⣄⡀⠀⠀',
    '⠀⣰⠋⡀⠀⠀⠰⠆⠀⠀⢀⠙⣆⠀',
    '⢰⠃⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠘⡆',
    '⣿⠀⠀⢠⠞⢦⠀⠀⡴⠳⡄⠀⠀⣿',
    '⠸⡄⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⢠⠇',
    '⠀⠹⣄⠀⠀⠀⠀⠀⠀⠀⠀⣠⠏⠀',
    '⠀⠀⠈⠙⠲⠤⣤⣤⠤⠖⠋⠁⠀⠀',
  ],
  error: [
    '⠀⠀⢀⣠⠴⠒⠛⠛⠒⠦⣄⡀⠀⠀',
    '⠀⣰⠋⠀⠀⠀⠀⠀⠀⠀⠀⠙⣆⠀',
    '⢰⠃⠀⢀⠀⢀⠀⠀⡀⠀⡀⠀⠘⡆',
    '⣿⠀⠀⢀⠕⢅⠀⠀⡨⠪⡀⠀⠀⣿',
    '⠸⡄⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⢠⠇',
    '⠀⠹⣄⠀⠀⠀⠀⠀⠀⠀⠀⣠⠏⠀',
    '⠀⠀⠈⠙⠲⠤⣤⣤⠤⠖⠋⠁⠀⠀',
  ],
  thinking: [
    '⠀⠀⢀⣠⠴⠒⠛⠛⠒⠦⣄⡀⠀⠀',
    '⠀⣰⠋⠀⠀⢠⣶⣦⠀⣴⣶⡄⠙⣆⠀'.slice(0, 14),
    '⢰⠃⠀⠀⠀⢸⣿⣿⠀⣿⣿⡇⠘⡆',
    '⣿⠀⠀⠀⠀⠘⠿⠟⠀⠻⠿⠃⠀⣿',
    '⠸⡄⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⢠⠇',
    '⠀⠹⣄⠀⠀⠀⠀⠀⠀⠀⠀⣠⠏⠀',
    '⠀⠀⠈⠙⠲⠤⣤⣤⠤⠖⠋⠁⠀⠀',
  ],
  blink: [
    '⠀⠀⢀⣠⠴⠒⠛⠛⠒⠦⣄⡀⠀⠀',
    '⠀⣰⠋⠀⠀⠀⠀⠀⠀⠀⠀⠙⣆⠀',
    '⢰⠃⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠘⡆',
    '⣿⠀⠀⢠⣤⣤⠀⠀⣤⣤⡄⠀⠀⣿',
    '⠸⡄⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⢠⠇',
    '⠀⠹⣄⠀⠀⠀⠀⠀⠀⠀⠀⣠⠏⠀',
    '⠀⠀⠈⠙⠲⠤⣤⣤⠤⠖⠋⠁⠀⠀',
  ],
};

// S'assure que `thinking` garde exactement 14 caractères par ligne
(BRAD_BRAILLE_AVATARS as Record<BradTerminalMood, string[]>).thinking = [
  '⠀⠀⢀⣠⠴⠒⠛⠛⠒⠦⣄⡀⠀⠀',
  '⠀⣰⠋⠀⠀⠀⠀⠀⠀⠀⠀⠙⣆⠀',
  '⢰⠃⠀⠀⢠⣶⣦⠀⠀⣴⣶⡄⠘⡆',
  '⣿⠀⠀⠀⢸⣿⣿⠀⠀⣿⣿⡇⠀⣿',
  '⠸⡄⠀⠀⠘⠿⠟⠀⠀⠻⠿⠃⢠⠇',
  '⠀⠹⣄⠀⠀⠀⠀⠀⠀⠀⠀⣠⠏⠀',
  '⠀⠀⠈⠙⠲⠤⣤⣤⠤⠖⠋⠁⠀⠀',
];

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[38;5;75m',
  emerald: '\x1b[38;5;78m',
  amber: '\x1b[38;5;214m',
  red: '\x1b[38;5;203m',
  white: '\x1b[97m',
  gray: '\x1b[38;5;244m',
} as const;

export function shouldUseAnsiColor(
  stream: { isTTY?: boolean } = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.FORCE_COLOR === '0') return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '') return true;
  return Boolean(stream?.isTTY);
}

function toneColor(tone: BradTerminalTone): string {
  switch (tone) {
    case 'pro':
      return ANSI.cyan;
    case 'perso':
      return ANSI.emerald;
    case 'crisis':
      return ANSI.amber;
    case 'error':
      return ANSI.red;
    default:
      return ANSI.white;
  }
}

export function paint(text: string, code: string, useColor: boolean): string {
  return useColor ? `${code}${text}${ANSI.reset}` : text;
}

export function wrapText(text: string, maxWidth: number): string[] {
  const width = Math.max(24, maxWidth);
  const out: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    const clean = para.trim();
    if (!clean) {
      out.push('');
      continue;
    }
    const words = clean.split(/\s+/);
    let current = '';
    for (const w of words) {
      if (!current) {
        current = w;
      } else if (current.length + 1 + w.length <= width) {
        current += ` ${w}`;
      } else {
        out.push(current);
        current = w;
      }
    }
    if (current) out.push(current);
  }
  return out;
}

export function renderBradAvatarLines(
  mood: BradTerminalMood = 'idle',
  options: { tone?: BradTerminalTone; useColor?: boolean } = {},
): string[] {
  const useColor = options.useColor ?? shouldUseAnsiColor();
  const color = toneColor(options.tone ?? (mood === 'error' ? 'error' : 'pro'));
  const raw = BRAD_BRAILLE_AVATARS[mood] ?? BRAD_BRAILLE_AVATARS.idle;
  return raw.map((line) => paint(line, color, useColor));
}

export interface BradBannerOptions {
  mood?: BradTerminalMood;
  tone?: BradTerminalTone;
  title?: string;
  subtitle?: string;
  speech: string;
  footer?: string;
  width?: number;
  useColor?: boolean;
}

/**
 * Affiche l'avatar Braille HD (14×7) à gauche et le bloc de dialogue Brad aligné à droite.
 */
export function renderBradBanner(options: BradBannerOptions): string {
  const useColor = options.useColor ?? shouldUseAnsiColor();
  const mood = options.mood ?? 'sarcastic';
  const tone = options.tone ?? (mood === 'error' ? 'error' : 'pro');
  const avatarLines = renderBradAvatarLines(mood, { tone, useColor });

  const rightWidth = Math.max(36, Math.min(68, (options.width ?? 76) - 18));
  const rightLines: string[] = [];

  if (options.title) {
    const sub = options.subtitle ? `  ${paint(options.subtitle, ANSI.gray, useColor)}` : '';
    rightLines.push(`${paint(options.title, `${ANSI.bold}${ANSI.white}`, useColor)}${sub}`);
    rightLines.push(paint('─'.repeat(Math.min(rightWidth, 54)), ANSI.gray, useColor));
  }

  const speechLines = wrapText(options.speech, rightWidth - 2);
  for (let i = 0; i < speechLines.length; i += 1) {
    const prefix = i === 0 ? '« ' : '  ';
    const suffix = i === speechLines.length - 1 ? ' »' : '';
    rightLines.push(paint(`${prefix}${speechLines[i]}${suffix}`, ANSI.white, useColor));
  }

  if (options.footer) {
    rightLines.push('');
    rightLines.push(paint(options.footer, ANSI.dim, useColor));
  }

  const totalRows = Math.max(avatarLines.length, rightLines.length);
  const avatarPad = ' '.repeat(14);
  const merged: string[] = [];
  for (let i = 0; i < totalRows; i += 1) {
    const left = avatarLines[i] ?? avatarPad;
    const right = rightLines[i] ?? '';
    merged.push(right ? `${left}   ${right}` : left);
  }
  return merged.join('\n');
}

/**
 * Réplique compacte de Brad entre deux étapes d'un wizard CLI.
 */
export function renderBradQuip(
  speech: string,
  options: { tone?: BradTerminalTone; useColor?: boolean } = {},
): string {
  const useColor = options.useColor ?? shouldUseAnsiColor();
  const tone = options.tone ?? 'pro';
  const badge = paint('◉ Brad', `${ANSI.bold}${toneColor(tone)}`, useColor);
  const lines = wrapText(speech, 64);
  return lines
    .map((line, i) =>
      i === 0
        ? `  ${badge} ${paint(`« ${line}${lines.length === 1 ? ' »' : ''}`, ANSI.white, useColor)}`
        : `         ${paint(`  ${line}${i === lines.length - 1 ? ' »' : ''}`, ANSI.white, useColor)}`,
    )
    .join('\n');
}

export function renderBradSectionTitle(
  step: string,
  title: string,
  useColor: boolean = shouldUseAnsiColor(),
): string {
  return `\n${paint(step, `${ANSI.bold}${ANSI.cyan}`, useColor)} ${paint(title, `${ANSI.bold}${ANSI.white}`, useColor)}`;
}

export interface BradSpinnerHandle {
  update: (label: string) => void;
  logAbove: (line: string) => void;
  stop: (finalLine?: string) => void;
}

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
const EYE_FRAMES = ['(●●)', '(●●)', '(●●)', '(◔◔)', '(◔◔)', '(●●)', '(●●)', '(──)', '(●●)', '(◕◕)'] as const;

/**
 * Indicateur animé « Brad réfléchit… » avec micro-yeux expressifs, étape live et chrono.
 * S'efface proprement dès l'arrivée du 1er token streamé ; reste muet hors TTY (pipes/JSON).
 */
export function createBradSpinner(
  initialLabel = 'Brad réfléchit…',
  options: {
    tone?: BradTerminalTone;
    useColor?: boolean;
    stream?: NodeJS.WriteStream;
    enabled?: boolean;
  } = {},
): BradSpinnerHandle {
  const stream = options.stream ?? process.stderr;
  const enabled = options.enabled ?? Boolean(stream?.isTTY);
  const useColor = options.useColor ?? shouldUseAnsiColor(stream);
  const color = toneColor(options.tone ?? 'pro');

  if (!enabled) {
    return {
      update: () => {},
      logAbove: () => {},
      stop: () => {},
    };
  }

  const normalizeSpinnerLabel = (raw: string): string =>
    raw.trim().replace(/^Brad\s+/i, '');

  let label = normalizeSpinnerLabel(initialLabel) || 'réfléchit…';
  let tick = 0;
  let stopped = false;
  const startedAt = Date.now();

  const renderFrame = () => {
    if (stopped) return;
    const spin = SPINNER_FRAMES[tick % SPINNER_FRAMES.length];
    const eyes = EYE_FRAMES[Math.floor(tick / 3) % EYE_FRAMES.length];
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    const badge = paint(`${spin} ${eyes} Brad`, `${ANSI.bold}${color}`, useColor);
    const msg = paint(label, ANSI.white, useColor);
    const timer = paint(`(${elapsedSec}s)`, ANSI.gray, useColor);
    stream.write(`\r\x1b[2K  ${badge} ${msg} ${timer}`);
    tick += 1;
  };

  renderFrame();
  const interval = setInterval(renderFrame, 90);
  interval.unref?.();

  return {
    update(nextLabel: string) {
      if (stopped) return;
      const clean = normalizeSpinnerLabel(nextLabel);
      if (clean) {
        label = clean;
        renderFrame();
      }
    },
    logAbove(line: string) {
      if (stopped) return;
      stream.write(`\r\x1b[2K${line}\n`);
      renderFrame();
    },
    stop(finalLine?: string) {
      if (stopped) return;
      stopped = true;
      clearInterval(interval);
      stream.write('\r\x1b[2K');
      if (finalLine) {
        stream.write(`${finalLine}\n`);
      }
    },
  };
}

export const CLI_ANSI = ANSI;
