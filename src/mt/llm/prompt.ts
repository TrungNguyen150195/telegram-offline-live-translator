/**
 * Issue #44 — LLM translator prompting + output sanitizing.
 *
 * The LLM consumes the #43 context window NATIVELY inside the prompt: the
 * engine (not the pipeline) owns prompt construction, so `src/asr/pipeline.ts`
 * stays byte-identical (AC-LLM-4). The engine translates ONLY the final
 * sentence; prior sentences are marked as context and never re-emitted.
 *
 * The output sanitizer hardens against instruct-model artifacts (markdown
 * fences, "Translation:" labels, wrapping quotes, Qwen3 reasoning blocks,
 * echoed context) so the caption always shows plain single-sentence text.
 */
import type { Lang } from '../../shared/types';
import { toSentenceLine } from '../context';

const LANG_NAMES: Record<Lang, string> = { de: 'German', en: 'English', vi: 'Vietnamese' };

/**
 * Verified few-shot example pairs (issue #49 quality validation: the Qwen3-1.7B
 * scored de->vi 10/10 and vi->de ~9/10 WITH these examples vs. semantic
 * inversions without them — e.g. "somm hon" -> "früher", "lock the door").
 * Only the de<->vi directions are keyed: en pairs use Bergamot (no LLM).
 * Keys are `from->to` pairs.
 */
const FEW_SHOT_EXAMPLES: Record<string, Array<[string, string]>> = {
  'de->vi': [
    ['Guten Morgen! Wie geht es dir heute?', 'Chào buổi sáng! Hôm nay bạn thế nào?'],
    ['Vergiss nicht, die Tür abzuschließen, wenn du gehst.', 'Đừng quên khóa cửa khi bạn ra ngoài.'],
  ],
  'vi->de': [
    ['Đừng quên khóa cửa khi bạn ra ngoài.', 'Vergessen Sie nicht, die Tür abzuschließen, wenn Sie hinausgehen.'],
    ['Bác sĩ khuyên tôi nên ngủ sớm hơn và uống nhiều nước.', 'Der Arzt rät mir, früher zu schlafen und mehr Wasser zu trinken.'],
  ],
};

/**
 * System instruction (AC-LLM-2a): restrict the model to exactly one
 * translation output — no explanations, no context echo. For the de<->vi
 * directions the instruction carries TWO verified few-shot example pairs
 * (issue #49 quality validation): they anchor the small model's semantics
 * while keeping the "Output ONLY the translation" contract.
 */
export function buildLlmSystemInstruction(from: Lang, to: Lang): string {
  const base =
    `You are a translation engine. Translate the user's ${LANG_NAMES[from]} text to ` +
    `${LANG_NAMES[to]}. Output ONLY the translation, nothing else.`;
  const examples = FEW_SHOT_EXAMPLES[`${from}->${to}`];
  if (!examples || examples.length === 0) return base;
  const lines = ['Examples:'];
  for (const [src, dst] of examples) {
    lines.push(`${LANG_NAMES[from]}: ${src}`);
    lines.push(`${LANG_NAMES[to]}: ${dst}`);
  }
  return `${base}\n\n${lines.join('\n')}`;
}

/** One LLM prompt: system + user message handed to the runtime. */
export interface LlmPrompt {
  system: string;
  user: string;
}

/**
 * Build the prompt for one translation call (AC-LLM-2b/2c): up to
 * CONTEXT_WINDOW_MAX prior sentences marked as context, then the current
 * sentence marked as the sentence to translate.
 */
export function buildLlmPrompt(
  context: readonly string[],
  sentence: string,
  from: Lang,
  to: Lang,
): LlmPrompt {
  const parts: string[] = [];
  if (context.length > 0) {
    parts.push('Context (previous sentences, do not translate):');
    for (const line of context) parts.push(toSentenceLine(line));
    parts.push('');
  }
  parts.push('Sentence to translate:');
  parts.push(toSentenceLine(sentence));
  return { system: buildLlmSystemInstruction(from, to), user: parts.join('\n') };
}

/** Bounded generation: one sentence, tight latency + KV-cache budget (#44). */
export const LLM_MAX_TOKENS = 128;
export const LLM_TEMPERATURE = 0.1;

/** Qwen3 reasoning markers, built from pieces (kept out of raw literals). */
const THINK_OPEN = '<' + 'think>';
const THINK_CLOSE = '</' + 'think>';

/**
 * Strip instruct-model artifacts down to plain single-sentence text:
 * Qwen3 reasoning blocks, markdown fences, "Translation:"-style labels, one
 * layer of wrapping quotes, and ALL line breaks (the MtEngine result must be
 * one line — see stripContextTranslation's line contract).
 */
export function sanitizeLlmOutput(raw: string): string {
  let text = raw ?? '';
  // Qwen3 thinking-mode artifacts (enable_thinking is also disabled at the
  // template level; this guards degenerate templates/adapters).
  text = text.replace(new RegExp(THINK_OPEN + '[\\s\\S]*?' + THINK_CLOSE, 'gi'), ' ');
  text = text.replace(new RegExp('</?th' + 'ink>', 'gi'), ' ');
  // Markdown fences: keep the fenced content when present, drop markers otherwise.
  const fenced = text.match(/```[a-zA-Z0-9_-]*[ \t]*\n?([\s\S]*?)```/);
  text = fenced ? fenced[1] : text.replace(/```[a-zA-Z0-9_-]*/g, ' ');
  // "Translation:" / "Übersetzung:" / "Bản dịch:" labels.
  text = text.replace(/^\s*(?:translation|übersetzung|bản dịch)\s*[:：]\s*/i, '');
  text = text.trim();
  // One layer of symmetric wrapping quotes (straight or typographic).
  const pairs: Record<string, string> = {
    '"': '"',
    "'": "'",
    '\u201C': '\u201D',
    '\u201D': '\u201C',
    '\u00AB': '\u00BB',
    '\u00BB': '\u00AB',
    '\u2018': '\u2019',
    '\u2019': '\u2018',
    '\u2039': '\u203A',
    '\u203A': '\u2039',
    '\u201E': '\u201C',
  };
  if (text.length >= 2 && pairs[text[0]] === text[text.length - 1]) {
    text = text.slice(1, -1).trim();
  }
  // Exactly one line, single-spaced (stripContextTranslation contract).
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Parse a context-aware MT input (context lines + final sentence, joined with
 * '\n' by buildContextAwareMtInput) into context + sentence. A single-line
 * input (provisional path, or first segment of a session) carries no context.
 */
export function parseContextInput(text: string): { context: string[]; sentence: string } {
  const lines = text.split('\n');
  const sentence = lines[lines.length - 1];
  const context = lines
    .slice(0, -1)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return { context, sentence };
}
