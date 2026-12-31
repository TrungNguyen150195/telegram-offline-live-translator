/**
 * Session/captions state machine (AC-5, AC-6, AC-8, AC-16).
 * Pure reducer — unit tested headless; the Preact UI subscribes to it.
 */
import type { Caption, LangPair, SessionPhase } from '../shared/types';

export interface SessionState {
  pair: LangPair;
  phase: SessionPhase;
  captions: Caption[];
  /** Bumped on every language switch; stale-generation events are dropped (AC-8). */
  generation: number;
}

export type SessionAction =
  | { type: 'START' }
  | { type: 'STOP' }
  | { type: 'PAUSE' }
  | { type: 'RESUME' }
  | { type: 'SWITCH_PAIR'; pair: LangPair }
  | { type: 'PARTIAL'; segmentId: string; text: string; pair: LangPair; generation: number; speakerId?: number | null }
  | { type: 'FINAL'; segmentId: string; text: string; pair: LangPair; generation: number; speakerId?: number | null }
  | {
      type: 'TRANSLATED';
      segmentId: string;
      translatedText: string;
      generation: number;
      /**
       * True for a throttled streaming translation of a still-partial
       * segment (issue #8): stored in `provisionalTranslation`, never
       * touches `translatedText`, and never reaches TTS / latency metrics.
       */
      provisional?: boolean;
    };

export function initialSessionState(pair: LangPair = 'de->en'): SessionState {
  return { pair, phase: 'idle', captions: [], generation: 0 };
}

function upsertCaption(captions: Caption[], caption: Caption): Caption[] {
  const idx = captions.findIndex((c) => c.id === caption.id);
  if (idx === -1) return [...captions, caption];
  const next = captions.slice();
  next[idx] = { ...next[idx], ...caption };
  return next;
}

export function reduceSession(state: SessionState, action: SessionAction): SessionState {
  switch (action.type) {
    case 'START':
      return { ...state, phase: 'recording' };
    case 'STOP':
      // Transcript is preserved on stop (AC-16 / non-regression invariant).
      return { ...state, phase: 'stopped' };
    case 'PAUSE':
      return state.phase === 'recording' ? { ...state, phase: 'paused' } : state;
    case 'RESUME':
      return state.phase === 'paused' ? { ...state, phase: 'recording' } : state;
    case 'SWITCH_PAIR':
      // AC-8: clear captions so no stale cross-language caption can appear as
      // current; the generation bump makes in-flight results from the old
      // pair drop on arrival.
      return {
        pair: action.pair,
        phase: state.phase,
        captions: [],
        generation: state.generation + 1,
      };
    case 'PARTIAL': {
      if (action.generation !== state.generation || action.pair !== state.pair) return state;
      const existing = state.captions.find((c) => c.id === action.segmentId);
      return {
        ...state,
        captions: upsertCaption(state.captions, {
          id: action.segmentId,
          sourceText: action.text,
          translatedText: null,
          // Preserve the provisional translation already shown for this
          // segment (issue #8): partial upserts must not wipe it.
          provisionalTranslation: existing?.provisionalTranslation ?? null,
          isPartial: true,
          // Speaker label (issue #11): assigned once per segment by the
          // pipeline's diarizer; null keeps any existing label (and stays
          // null entirely when diarization is OFF — AC-4).
          speakerId: action.speakerId ?? existing?.speakerId ?? null,
          pair: action.pair,
          generation: action.generation,
        }),
      };
    }
    case 'FINAL': {
      if (action.generation !== state.generation || action.pair !== state.pair) return state;
      const existing = state.captions.find((c) => c.id === action.segmentId);
      return {
        ...state,
        captions: upsertCaption(state.captions, {
          id: action.segmentId,
          sourceText: action.text,
          translatedText: null,
          isPartial: false,
          // FINAL carries the segment's one dominant speaker label (issue
          // #11): reuse the label already shown on the partials so the
          // label is stable across partial -> final for one segment.
          speakerId: action.speakerId ?? existing?.speakerId ?? null,
          pair: action.pair,
          generation: action.generation,
        }),
      };
    }
    case 'TRANSLATED': {
      if (action.generation !== state.generation) return state;
      const idx = state.captions.findIndex((c) => c.id === action.segmentId);
      if (idx === -1) return state;
      const captions = state.captions.slice();
      if (action.provisional) {
        // Provisional (issue #8): fills the provisional slot only. It must
        // never overwrite a final translation (a late provisional arriving
        // after FINAL is dropped by the pipeline, this is belt-and-braces).
        if (captions[idx].translatedText !== null) return state;
        captions[idx] = { ...captions[idx], provisionalTranslation: action.translatedText };
      } else {
        // Final translation replaces the provisional one in place (AC-PT-2).
        captions[idx] = { ...captions[idx], translatedText: action.translatedText, provisionalTranslation: null };
      }
      return { ...state, captions };
    }
  }
}
