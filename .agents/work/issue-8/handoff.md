# GitHub Issue #8 — Streaming (provisional) translation + faster/more natural TTS
- **Type:** Requirement (enhancement)
- **Issue:** #8 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/8)
- **Branch:** rides on `feat/issue-2-real-wasm-engines` (stacked on unmerged PR #6; commits tagged `(#8)`, PR body updated with `Re #8`)
- **Current Stage:** DEV
- **BA Specification:** see issue #8 body (AC-PT-1..7). Design decisions made at intake (no open questions):
  - Provisional translation throttled to ~1 update / 700 ms per segment, only on material text change (word-count increase or meaningful length delta); one in-flight provisional MT per segment (new partials mark dirty, re-run after completion if still stale).
  - Provisional translations visually distinct (dimmed/italic) and replaced in-place by the final translation.
  - TTS speaks FINALIZED translations only — the pipeline onTranslated hook must NOT fire for provisional translations (AC-PT-5).
  - TTS rate raised to ~1.15 (named constant, configurable) — addresses "faster voice"; voice stays local-only (Linh/vi-VN etc., never cloud voices) — addresses "sounds Vietnamese" (correct voice already selected since the async-voice fix; quality ceiling = installed OS voices).
  - Latency instrumentation (AC-6/AC-11 metrics) must record FINAL translations only, not provisional ones.
  - Measured headroom: real MT is ~20-150 ms/pass (direct), ~240 ms total (pivot) — throttle dominates; no perf risk.

## Dev Implementation (issue #8 — streaming/provisional translation + faster TTS)

### Provisional (streaming) translation (AC-PT-1..4, AC-PT-7)
- `src/asr/pipeline.ts` — `handlePartial` now schedules a throttled provisional translation per segment: min interval `PROVISIONAL_THROTTLE_MS = 700` (injectable `provisionalThrottleMs` + `now` clock), gated by `isMaterialPartialChange` (word-count increase OR length delta >= 8 chars; whitespace/punctuation ticks never trigger MT). At most ONE in-flight provisional MT per segment — a newer partial marks the segment dirty and a single re-run (throttle-bypassed, material-gated) happens after the in-flight pass completes. Uses the same `translateWithTimings`, so pivot pairs (de<->vi, 2 passes) work transparently (AC-PT-3).
- Stale/supersede guards (AC-PT-2/4): provisional results respect generation+pair (AC-8); segments whose FINAL has dispatched are tracked in `finalizedSegments` so a late-completing provisional never overwrites the final; provisional bookkeeping is reset on stop/switchPair/dispose; no provisional work while paused or stopped.
- Errors: provisional failures are swallowed (no banner spam) — the final translation path keeps its existing visible-error behavior.
- `src/session/sessionStore.ts` — `TRANSLATED` carries `provisional?`; `Caption.provisionalTranslation` (optional) holds it: PARTIAL upserts PRESERVE an existing provisional translation, FINAL keeps it until the real translation lands, final TRANSLATED replaces it in place and clears the marker; a belt-and-braces reducer guard also drops a provisional arriving over a final.
- `src/app/components.tsx` + `styles.css` — provisional renders as `<span class="translation provisional">` (opacity 0.55 + italic) only while `translatedText === null`; final renders as today (AC-PT-1 visual distinction, AC-PT-2 same-slot replacement).
- AC-PT-5: the pipeline `onTranslated` (TTS) hook fires ONLY on the final translation dispatch — provisional dispatches never reach it. AC-PT-7: `markSegmentFinalized`/`markTranslationRendered` stay on the final path only.

### TTS rate (AC-PT-6)
- `src/speech/tts.ts` — new exported `SPEAK_RATE = 1.15` applied to `utterance.rate` in `defaultUtterance`. Everything else (local-voice preference, dedupe, cancel, persistence) unchanged.

### Voice quality ("more like Vietnamese")
- No code change needed: since the async-voice fix, `pickVoice` re-picks on every speak and prefers `localService === true` voices — the local vi voice (e.g. macOS "Linh"/vi-VN) is selected and cloud (Google network) voices are excluded. Voice QUALITY ceiling = installed OS voices; on macOS, enhanced voices install via System Settings > Accessibility > Spoken Content > System voice > Manage Voices (documented in the actionable hint copy).

### Tests (158 -> 175; +17)
- `tests/provisional-translation.test.ts` (NEW, 16): reducer slot semantics (fill/preserve/replace, no duplicates, stale-generation drop, late-provisional belt-and-braces, `.provisional` render class); `isMaterialPartialChange` unit cases; pipeline throttle, material gate, in-flight dedupe + dirty re-run, FINAL supersedes in-flight provisional (no overwrite, no duplicate), pivot 2-pass provisional, silent provisional errors vs visible final errors, latency metrics final-only, no provisional work after pause/stop, pair-switch drops in-flight provisional.
- `tests/speech.test.ts` (+1): utterance.rate === SPEAK_RATE (> 1).

### PR note
- Same stacked branch `feat/issue-2-real-wasm-engines` (PR #6); PR body updated with "## Issue #8 — Re #8" (no closing keyword).

### Verification
- Gates local: lint ✅, typecheck ✅, test 175/175 ✅ (24 files), build ✅. CI intentionally not watched.
