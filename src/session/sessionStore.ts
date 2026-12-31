/**
 * Session/captions state machine (AC-5, AC-6, AC-8, AC-16).
 * Pure reducer — unit tested headless; the Preact UI subscribes to it.
 */
import type { Caption, LangPair, SessionPhase } from '../shared/types';

/**
 * Issue #24 (AC-1): render-state caption window. At most the most recent
 * CAPTION_WINDOW_CAP captions are held in memory / rendered; older entries
 * are evicted from render state but stay in persistence (transcripts).
 */
export const CAPTION_WINDOW_CAP = 200;

/** Bounded-window helper: keep only the most recent CAPTION_WINDOW_CAP entries. */
export function capCaptionWindow(captions: Caption[]): Caption[] {
  return captions.length > CAPTION_WINDOW_CAP
    ? captions.slice(captions.length - CAPTION_WINDOW_CAP)
    : captions;
}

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
    }
  | {
      /**
       * Issue #24 (AC-2): boot restore. Seeds render state from persisted
       * transcripts; the reducer caps the restored list to the most recent
       * CAPTION_WINDOW_CAP entries (full history stays in storage).
       */
      type: 'RESTORE';
      captions: Caption[];
    };

export function initialSessionState(pair: LangPair = 'de->en'): SessionState {
  return { pair, phase: 'idle', captions: [], generation: 0 };
}

function upsertCaption(captions: Caption[], caption: Caption): Caption[] {
  const idx = captions.findIndex((c) => c.id === caption.id);
  if (idx === -1) {
    // Issue #24 (AC-1): bounded append — evicting the OLDEST caption keeps
    // render state flat; the evicted segment stays in persisted transcripts.
    // A late update targeting an evicted id is then dropped by TRANSLATED
    // (idx === -1) — no phantom re-insertion (BA edge case).
    return capCaptionWindow([...captions, caption]);
  }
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
    case 'RESTORE':
      // Issue #24 (AC-2): boot restore keeps only the most recent window in
      // memory; nothing is deleted from storage. Generation/phase untouched
      // so a restored caption can never shadow a live session's stale-guard.
      return { ...state, captions: capCaptionWindow(action.captions) };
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
