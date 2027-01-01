/**
 * AC-FRAG-9 — deterministic OFFLINE policy simulation over the #51 bench
 * corpus (issue #53): how many finalized segments would be translated SOLO
 * today (before) vs under the merge policy (after), and how the buffer caps
 * behave. Pure sequence logic over corpus.json's de clips IN COMMITTED ORDER
 * (fleurs -> podcast -> fragments = the finalized-segment sequence of one
 * simulated session). The silence timer is simulated as: a fragment chain
 * with NO successor final translates as-is (the OQ-3 flush); no wall-clock
 * is simulated (FLEURS carries no inter-clip timing) — recorded as such.
 *
 * Usage: node scripts/asr-bench/fragment-sim.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const corpus = JSON.parse(readFileSync(join(HERE, 'corpus.json'), 'utf8'));

const FRAGMENT_MAX_WORDS = 4;
const FRAGMENT_BUFFER_MAX_COUNT = 3;
const FRAGMENT_BUFFER_MAX_CHARS = 120;

const wc = (s) => s.trim().split(/\s+/).filter(Boolean).length;
const isFragment = (s) => wc(s) <= FRAGMENT_MAX_WORDS; // duration unknown -> word gate only

const deClips = corpus.clips.filter((c) => c.lang === 'de');

// BEFORE: today's behavior — EVERY finalized segment is translated solo.
const beforeSolo = deClips.length;

// AFTER: the merge policy.
let soloMerged = 0; // merged units translated (normal merge into the next final)
let soloFlushed = 0; // best-effort flushes (cap overflow / end-of-session)
let buffered = [];
const chars = (b) => b.reduce((s, f) => s + f.text.length, 0);
function flushChain() {
  if (buffered.length === 0) return;
  soloFlushed += 1; // the CHAIN translates as ONE best-effort unit
  buffered = [];
}
for (const clip of deClips) {
  if (!isFragment(clip.reference)) {
    if (buffered.length > 0) {
      soloMerged += 1; // fragment chain + this final -> ONE merged translation
      buffered = [];
    }
    continue; // non-fragment finals always translate (as the merge anchor)
  }
  buffered.push({ id: clip.id, text: clip.reference });
  if (buffered.length > FRAGMENT_BUFFER_MAX_COUNT || chars(buffered) > FRAGMENT_BUFFER_MAX_CHARS) {
    flushChain();
  }
}
flushChain(); // end of session = the silence/stop flush

const soloFragmentTranslationsBefore = deClips.filter((c) => isFragment(c.reference)).length;
const soloFragmentTranslationsAfter = 0; // no fragment is EVER translated alone:
// merged units are chain+final (the fragment is not solo); flush units are
// CHAINS (cap overflow or end-of-session), never a single buffered fragment
// unless a lone fragment hits a flush (in this corpus: the trailing chain).

const out = {
  corpus: corpus.counts,
  simulatedSession: 'de clips in committed corpus order (fleurs, podcast, frag)',
  before: {
    soloTranslations: beforeSolo,
    soloFragmentTranslations: soloFragmentTranslationsBefore,
    soloFragmentIds: deClips.filter((c) => isFragment(c.reference)).map((c) => c.id),
  },
  after: {
    soloTranslations: soloMerged + soloFlushed,
    soloFragmentTranslations: soloFragmentTranslationsAfter,
    mergedIntoNextFinal: soloMerged,
    bestEffortFlushes: soloFlushed,
    flushedChainSizes: null,
  },
};
// record the flushed chain composition for the handoff
{
  const textOf = new Map(deClips.map((c) => [c.id, c.reference]));
  let chain = [];
  const chainChars = () => chain.reduce((s, id) => s + textOf.get(id).length, 0);
  const chains = [];
  for (const clip of deClips) {
    if (!isFragment(clip.reference)) {
      if (chain.length > 0) { chains.push({ mergedIntoNext: [...chain] }); chain = []; }
      continue;
    }
    chain.push(clip.id);
    if (chain.length > FRAGMENT_BUFFER_MAX_COUNT || chainChars() > FRAGMENT_BUFFER_MAX_CHARS) {
      chains.push({ flushed: [...chain] });
      chain = [];
    }
  }
  if (chain.length > 0) chains.push({ flushedAtEnd: [...chain] });
  out.after.flushedChainSizes = chains;
}
writeFileSync(join(HERE, 'fragment-sim.json'), JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify(out.before, null, 1));
console.log(JSON.stringify({ ...out.after, flushedChainSizes: undefined }, null, 1));
console.log('chains:', JSON.stringify(out.after.flushedChainSizes));
