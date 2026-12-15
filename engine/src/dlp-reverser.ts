import { LlmMessage } from './types.js';

function escapeRegex(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Pseudonymisation aller-retour éphémère en RAM par tour (DLP Réversible) :
 * - Remplace les termes métier confidentiels (`customTerms` : noms clients, projets, codes internes)
 *   par des jetons opaques `[DLP:ENTITE_1]`, `[DLP:ENTITE_2]`, … avant tout envoi vers un LLM Cloud.
 * - Réhydrate automatiquement les jetons dans le flux SSE et la réponse finale localement en RAM.
 * - Ne s'applique JAMAIS aux secrets techniques (clés API, mots de passe, clés privées), qui restent
 *   masqués de façon irréversible par `DlpShield`.
 * - Aucune table de correspondance n'est jamais écrite sur disque.
 */
export class TurnDlpPseudonymizer {
  private readonly termEntries: Array<{
    term: string;
    regex: RegExp;
    placeholder: string;
  }> = [];
  private readonly placeholderToTerm = new Map<string, string>();
  private readonly usedPlaceholders = new Set<string>();
  private pseudonymizedReplacements = 0;

  constructor(customTerms: string[]) {
    const cleaned = Array.from(
      new Set(
        customTerms
          .map((t) => String(t ?? '').trim())
          .filter((t) => t.length >= 2 && !/^\[DLP:/i.test(t)),
      ),
    ).sort((a, b) => b.length - a.length);

    cleaned.forEach((term, idx) => {
      const placeholder = `[DLP:CONFIDENTIEL_${idx + 1}]`;
      const startsWord = /^[\p{L}\p{N}_]/u.test(term);
      const endsWord = /[\p{L}\p{N}_]$/u.test(term);
      const pattern = `${startsWord ? '(?<![\\p{L}\\p{N}_])' : ''}${escapeRegex(term)}${endsWord ? '(?![\\p{L}\\p{N}_])' : ''}`;
      this.termEntries.push({
        term,
        regex: new RegExp(pattern, 'giu'),
        placeholder,
      });
      this.placeholderToTerm.set(placeholder, term);
    });
  }

  hasTerms(): boolean {
    return this.termEntries.length > 0;
  }

  getUsedEntityCount(): number {
    return this.usedPlaceholders.size;
  }

  getPseudonymizedReplacements(): number {
    return this.pseudonymizedReplacements;
  }

  pseudonymizeText(input: string): { text: string; count: number } {
    if (!input || this.termEntries.length === 0) {
      return { text: input, count: 0 };
    }
    let out = input;
    let count = 0;
    for (const entry of this.termEntries) {
      entry.regex.lastIndex = 0;
      out = out.replace(entry.regex, () => {
        count += 1;
        this.pseudonymizedReplacements += 1;
        this.usedPlaceholders.add(entry.placeholder);
        return entry.placeholder;
      });
    }
    return { text: out, count };
  }

  pseudonymizeMessages(messages: LlmMessage[]): { messages: LlmMessage[]; count: number } {
    if (this.termEntries.length === 0) {
      return { messages, count: 0 };
    }
    let total = 0;
    const mapped = messages.map((m) => {
      const res = this.pseudonymizeText(m.content);
      total += res.count;
      return res.count > 0 ? { ...m, content: res.text } : m;
    });
    return { messages: mapped, count: total };
  }

  rehydrateText(input: string): { text: string; count: number } {
    if (!input || this.usedPlaceholders.size === 0) {
      return { text: input, count: 0 };
    }
    let count = 0;
    const out = input.replace(/\[DLP:CONFIDENTIEL_\d+\]/gi, (match) => {
      const original = this.placeholderToTerm.get(match.toUpperCase());
      if (!original) return match;
      count += 1;
      return original;
    });
    return { text: out, count };
  }

  /**
   * Filtre de streaming SSE : met en tampon tout préfixe partiel `[DLP:CONFIDENTIEL_...`
   * à cheval sur deux chunks pour réhydrater proprement sans scintillement.
   */
  createStreamRehydrator(onToken: (delta: string) => void): {
    push: (chunk: string) => void;
    flush: () => void;
  } {
    if (this.usedPlaceholders.size === 0) {
      return {
        push: (chunk) => onToken(chunk),
        flush: () => {},
      };
    }
    let pending = '';
    const MAX_TOKEN_LEN = 28; // "[DLP:CONFIDENTIEL_999999]"
    const partialPrefixRe =
      /\[(?:D(?:L(?:P(?::(?:C(?:O(?:N(?:F(?:I(?:D(?:E(?:N(?:T(?:I(?:E(?:L(?:_(?:\d*)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?$/i;

    return {
      push: (chunk: string) => {
        const combined = pending + chunk;
        const { text: replaced } = this.rehydrateText(combined);
        const tailMatch = replaced.slice(-MAX_TOKEN_LEN).match(partialPrefixRe);
        if (tailMatch && tailMatch[0].length > 0) {
          const cutIdx = replaced.length - tailMatch[0].length;
          const safeOut = replaced.slice(0, cutIdx);
          pending = replaced.slice(cutIdx);
          if (safeOut) onToken(safeOut);
        } else {
          pending = '';
          if (replaced) onToken(replaced);
        }
      },
      flush: () => {
        if (pending) {
          const { text } = this.rehydrateText(pending);
          pending = '';
          if (text) onToken(text);
        }
      },
    };
  }
}
