/**
 * Capture-completeness metrics for the ASR benchmark (issue #75 round 3).
 *
 * Two complementary, order-insensitive, deterministic metrics per arm, all
 * computed over normalizeForWer-normalized token sets (pinned in wer.mjs:
 * lowercase, punctuation stripped, apostrophe-contractions kept as one word,
 * umlauts/diacritics preserved).
 *
 *  - sentenceCaptured(refSent, hyp):  PRIMARY (per-ref-sentence). Fraction of
 *    the reference sentence's tokens (set semantics, order-insensitive)
 *    present anywhere in the hypothesis.
 *  - contentRecall(ref, hyp):         SECONDARY (aggregate). Fraction of the
 *    reference's content tokens (non-stopword) present anywhere in hyp.
 *
 * Pure functions only — no I/O, no model code.
 */
import { normalizeForWer } from './wer.mjs';

/** Pinned stopword list: German + the English filler words the refs leak. */
const STOPWORDS = new Set([
  'aber', 'alle', 'allem', 'allen', 'aller', 'alles', 'als', 'also', 'am', 'an', 'ander', 'auch',
  'auf', 'aus', 'bei', 'bin', 'bis', 'bist', 'da', 'damit', 'dann', 'der', 'den', 'des', 'dem',
  'die', 'das', 'dass', 'dein', 'deine', 'denn', 'derer', 'dessen', 'du', 'dich', 'dir', 'einer',
  'einem', 'einen', 'eines', 'er', 'es', 'euch', 'für', 'gegen', 'gewesen', 'hab', 'habe', 'haben',
  'hat', 'hatte', 'hatten', 'hier', 'hin', 'hinter', 'ich', 'mich', 'mir', 'im', 'ist',
  'ja', 'jede', 'jedem', 'jeden', 'jeder', 'jedes', 'jenes', 'jetzt', 'kann', 'kein', 'keine',
  'können', 'könnte', 'machen', 'man', 'manche', 'mein', 'meine', 'mit', 'muss', 'musste', 'nach',
  'nicht', 'nichts', 'noch', 'nun', 'nur', 'ob', 'oder', 'ohne', 'sehr', 'sein', 'seine', 'seinen',
  'sich', 'sie', 'sind', 'so', 'soll', 'sollte', 'sonst', 'über', 'um', 'und', 'uns', 'unser',
  'unter', 'vom', 'von', 'vor', 'wann', 'war', 'warum', 'was', 'weg', 'weil', 'weiter', 'welche',
  'wenn', 'wer', 'werde', 'werden', 'wie', 'wieder', 'will', 'wir', 'wird', 'wirst', 'wohl',
  'wo', 'wol', 'wollen', 'würde', 'zu', 'zum', 'zur', 'zwar', 'zwischen',
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'of', 'to', 'in', 'on', 'at', 'for', 'is', 'are',
  'was', 'were', 'it', 'its', 'this', 'that', 'these', 'those', 'i', 'you', 'he', 'she', 'we',
  'they', 'them', 'his', 'her', 'their', 'our', 'your', 'my', 'me', 'him', 'us', 'as', 'be',
  'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'can', 'could',
  'not', 'no', 'yes', 'with', 'from', 'by',
]);

/** Split normalized text into sentences on [.!?…] + whitespace boundary. */
export function splitSentences(text) {
  return (text ?? '')
    .split(/(?<=[.!?…])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Content-token recall of a single reference sentence in the hypothesis:
 * |set(refTokens) ∩ set(hypTokens)| / |set(refTokens)| after normalization.
 * 1.0 = every reference token appears somewhere in the hypothesis.
 */
export function sentenceCaptured(refSentence, hypText) {
  const ref = splitSentences(refSentence);
  if (ref.length === 0) return 0;
  const refTokens = new Set(normalizeForWer(refSentence).split(/\s+/).filter(Boolean));
  if (refTokens.size === 0) return 0;
  const hypTokens = new Set(normalizeForWer(hypText).split(/\s+/).filter(Boolean));
  let hit = 0;
  for (const t of refTokens) if (hypTokens.has(t)) hit++;
  return hit / refTokens.size;
}

/**
 * Aggregate capture over the whole corpus: total reference tokens matched /
 * total reference tokens (multiset intersection over normalized token bags).
 * 1.0 = perfect recall, 0.0 = nothing survived.
 */
export function contentRecall(refText, hypText) {
  const ref = normalizeForWer(refText).split(/\s+/).filter(Boolean);
  if (ref.length === 0) return 0;
  const hypTokens = new Set(normalizeForWer(hypText).split(/\s+/).filter(Boolean));
  let hit = 0;
  for (const t of ref) if (hypTokens.has(t)) hit++;
  return hit / ref.length;
}

/** Content-word recall with the pinned STOPWORDS removed from both sides. */
export function contentRecallStrict(refText, hypText) {
  const strip = (t) => t.split(/\s+/).filter((w) => w && !STOPWORDS.has(w.toLowerCase()));
  const ref = strip(refText);
  if (ref.length === 0) return 0;
  const hypTokens = new Set(strip(hypText).map((w) => w.toLowerCase()));
  if (hypTokens.size === 0) return 0;
  let hit = 0;
  for (const t of ref) if (hypTokens.has(t)) hit++;
  return hit / ref.length;
}
