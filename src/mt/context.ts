/**
 * Issue #42 — context-aware live translation helpers.
 *
 * `MtEngine.translate` is stateless per call (interface contract), so
 * cross-sentence context travels INSIDE the MT input text: the last
 * CONTEXT_WINDOW_MAX finalized source-language sentences are prepended to
 * segment N's text, oldest-first, separated by CONTEXT_SENTENCE_DELIMITER.
 * The pivot (translateWithTimings) already carries the whole text through
 * every hop, so each pass receives the context in that pass's language for
 * free; the caller strips the context translation from the final output
 * (stripContextTranslation) so only segment N's translation is dispatched.
 *
 * The constant sentence cap + char budget keep both the added WASM input
 * (latency) and the buffer (memory) bounded: a multi-hour session stays O(1)
 * (issue #24 bookkeeping-cap pattern, AC-CX-3).
 */

/** How many finalized source sentences are fed back as context (AC-CX-3). */
export const CONTEXT_WINDOW_MAX = 2;

/** Char budget for the joined context block (oldest sentences dropped first). */
export const CONTEXT_CHAR_BUDGET = 512;

/** Sentence delimiter between context sentences and segment N's text. */
export const CONTEXT_SENTENCE_DELIMITER = '\n';

/**
 * One sentence = one context line: collapse whitespace runs (including
 * newlines, which wordsToText-joined text can contain) to single spaces.
 */
export function toSentenceLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Bounded context selection (AC-CX-3 / edge case): walk newest-first and keep
 * whole sentences while the joined block fits the char budget — over-budget
 * sentences are dropped from the OLDEST side, never split mid-word. If even
 * the newest sentence alone exceeds the budget, keep its most recent text,
 * head-truncated at a word boundary.
 */
export function selectContextWithinBudget(
  sentences: readonly string[],
  budget: number = CONTEXT_CHAR_BUDGET,
): string[] {
  const picked: string[] = [];
  let total = 0;
  for (let i = sentences.length - 1; i >= 0; i--) {
    const sentence = sentences[i];
    const cost = sentence.length + (picked.length > 0 ? CONTEXT_SENTENCE_DELIMITER.length : 0);
    if (total + cost > budget) break;
    picked.unshift(sentence);
    total += cost;
  }
  if (picked.length === 0 && sentences.length > 0) {
    picked.push(truncateHeadAtWordBoundary(sentences[sentences.length - 1], budget));
  }
  return picked;
}

/** Keep the most recent `budget` chars, starting at a word boundary. */
function truncateHeadAtWordBoundary(sentence: string, budget: number): string {
  if (sentence.length <= budget) return sentence;
  const tail = sentence.slice(sentence.length - budget);
  const firstSpace = tail.indexOf(' ');
  return firstSpace === -1 ? tail : tail.slice(firstSpace + 1);
}

/**
 * Build the context-aware MT input. With NO context this returns the segment
 * text byte-identical to today's behavior (AC-CX-6); with context, every part
 * is collapsed to one line (edge case: newlines in segment text) and joined
 * oldest-first with the sentence delimiter.
 */
export function buildContextAwareMtInput(context: readonly string[], sentenceText: string): string {
  if (context.length === 0) return sentenceText;
  return [...context, sentenceText].map(toSentenceLine).join(CONTEXT_SENTENCE_DELIMITER);
}

/**
 * Strip the carried context translation from a context-aware MT output
 * (AC-CX-2): the model translated context + sentence as one block, the
 * dispatch/stored result must carry ONLY segment N's translation.
 *
 * Lenient (device-QA, issue #49): extra lines — the model occasionally
 * translates the context too or splits the sentence — degrade to the LAST
 * line (the fresh translation per the engine contract); a recoverable
 * result beats a visible error banner. Only a genuinely SHORT output
 * (fewer lines than context + sentence — the translation is missing)
 * degrades to an MT failure (existing banner path).
 */
export function stripContextTranslation(output: string, contextCount: number): string {
  if (contextCount <= 0) return output;
  const lines = output.split(CONTEXT_SENTENCE_DELIMITER);
  if (lines.length < contextCount + 1) {
    throw new Error(
      `context-aware MT output could not be stripped: expected ${contextCount + 1} sentence(s), got ${lines.length}`,
    );
  }
  return lines[lines.length - 1];
}
