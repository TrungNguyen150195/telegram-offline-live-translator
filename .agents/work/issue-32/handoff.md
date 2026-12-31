# GitHub Issue #32 — Page refresh should start with a clean conversation view (no auto-restore of previous captions)
- **Type:** Requirement
- **Issue:** #32 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/32)
- **Branch:** `fix/issue-32-clean-refresh`
- **Current Stage:** QA
- **QA Retry Count:** 0 / 2

## Coordinator Notes (user decisions, already approved)
- Refresh = clean slate: no auto-restore of previous captions on boot (user request).
- Watchdog (#28) interplay: post-reload view also starts clean; watchdog toast adjusted; acceptable.
- Transcripts store: keep chunked persistence machinery (#24) for storage-only use; never auto-render on boot. No new history UI in scope.

## BA Specification
- **Status:** READY_FOR_DEV

### Summary / Expected vs. Actual
- **Expected (issue #32):** A page refresh / app reopen starts with a **clean conversation view** — zero captions rendered, regardless of what is stored. Persisted transcripts remain **storage-only** (#24 machinery kept, never auto-rendered). No new history UI.
- **Actual:** `src/app/App.tsx` rehydrates on boot in two places:
  1. **Boot effect** (~L207): `setCaptions(restoreCaptions(pair))` renders the most recent `CAPTION_WINDOW_CAP` persisted captions immediately on reaching the ready screen.
  2. **Pipeline seeding** (~L390): `new AsrPipeline({ ..., initialCaptions: restoreCaptions(pair) })` seeds restored captions into pipeline state so they survive Start/stop cycles.
- **Approved semantics (Coordinator Notes):** refresh = clean slate. Post-watchdog-reload view also starts clean (accepted). Transcripts keep being **written** during sessions exactly as today.
- **Non-goals:** no deletion of stored transcripts, no history viewer, no change to chunked-write or quota-safety machinery, no change to watchdog firing/deferral/suppression logic.

### Acceptance Criteria

**AC-1 — Boot renders empty captions regardless of stored transcripts.**
- Given `localStorage` holds one or more persisted transcripts for the active pair (chunked **or** legacy single-key format),
- when the app boots to the ready screen (Telegram mode **and** demo mode),
- then the captions state is `[]` and `CaptionsView` renders **zero** `ul.captions li` items;
- and the boot path performs **no transcript reads** — `restoreCaptions()` (and the boot `setCaptions(restoreCaptions(pair))` call) is removed; boot never calls `listRecent`.

**AC-2 — Pipeline is no longer seeded with restored captions.**
- Given stored transcripts exist for the pair,
- when the user taps Start and a session begins,
- then the pipeline starts with an **empty** caption state (the `initialCaptions: restoreCaptions(pair)` argument is removed or passes `[]`);
- and the first caption shown comes from live ASR in the new session; a Start/stop cycle shows only new-session captions (stop still preserves the *in-memory* in-session transcript per AC-16 — only cross-boot restore is removed).

**AC-3 — Chunked transcript writes are unchanged during sessions.**
- Given a recording session produces finalized translations,
- when each `TRANSLATED` fires,
- then `transcripts().save(...)` still appends to bounded chunk keys (`transcripts.v1.chunk.<n>`) with exactly one bounded write per save, legacy migration on first save, and quota failures surfacing as the existing `StorageQuotaExceeded` banner while the session continues;
- and all `tests/session.test.ts` batching/quota/corrupt-chunk/legacy-migration tests pass **unchanged**.

**AC-4 — Watchdog marker/toast adjusted for clean-refresh semantics.**
- Given the watchdog fired and left the `watchdog.reloading` sessionStorage marker,
- when the app boots after the auto-reload,
- then the marker is still consumed at boot (cleared; never survives a subsequent manual reload) and an auto-dismissing info toast (~`BOOT_TOAST_MS` = 5 s) is shown;
- and the toast wording is exactly: **`Restarted to free memory. Captions start fresh.`** (replaces `'Reloaded to free memory'` — the old wording implied restored content; new wording matches the clean-slate semantics);
- and the captions view after a watchdog reload is empty (AC-1 applies);
- and the pre-reload notice banner (`Restarting to free memory…`) and the suppression banner are **unchanged**; marker write/read/clear mechanics and all watchdog timings are unchanged (only the toast string + stale comments in `App.tsx`/`memoryWatchdog.ts` referencing "the #24 restore path rehydrates the captions" are updated).

**AC-5 — In-session capped-window behavior (#24) unchanged.**
- Given an in-session run exceeding `CAPTION_WINDOW_CAP`,
- when partial/final/translated events occur,
- then upsert-by-segment-id, eviction of the oldest captions, dropped late `TRANSLATED` for evicted ids, and provisional-translation semantics are byte-identical to pre-#32;
- and the `tests/session.test.ts` "caption render window" and "RESTORE caps the restored captions" tests pass **untouched** (the `RESTORE` reducer stays in `sessionStore` for state-machine completeness; the App simply no longer feeds it restored entries).

**AC-6 — Non-regression.**
- **#28 watchdog:** all `tests/watchdog.test.ts` cases (sustained/critical thresholds, transient spike tolerance, unavailable samples, busy deferral + 10 s grace, marker-before-notice-before-reload order, sessionStorage-throw resilience, single-fire, reload-loop suppression + window) pass unchanged.
- **#27 caps/eviction:** neural TTS residency caps/eviction tests unchanged and green.
- **#13 / #19:** MT/asr engine caching semantics unchanged and green.
- **#10 download consent:** consent flow (plan-first, Download/Cancel, switch-with-consent) unchanged and green.
- **#30 single-voice:** one voice per target language, no per-speaker offsets; labels stay on captions only. Green.
- **Full suite green** (`npx vitest run`), including `tests/app.boot.test.tsx` after its required update (below).

### `listRecent` consumer decision
- After removing both `restoreCaptions` call sites, `listRecent`'s **only production consumer is gone**; `transcriptToCaption` (used solely by `restoreCaptions`) becomes unused too.
- **Decision (per Coordinator Notes — do not delete mid-issue):** keep `listRecent` and `transcriptToCaption` in `src/session/transcripts.ts`, each annotated with a doc comment, e.g.:
  `/** Test-only since #32 (clean refresh): no production consumer — boot/pipeline restore was removed. Kept for the storage-only transcripts design and a future history UI; do not delete in this issue. */`
- `listRecent` remains covered by its unit test (`tests/session.test.ts` "listRecent returns only the most recent limit entries"); `transcriptToCaption` becomes fully unused — acceptable for this issue; flag for cleanup when a history UI is scoped.

### Edge Cases & Error States
- **Legacy single-key storage:** boot neither reads nor migrates it; migration still occurs on the first in-session `save()` (unchanged). Legacy data stays invisible until a session writes — accepted (no history UI exists).
- **Watchdog reload with stored transcripts:** clean view + adjusted toast (AC-4). No special-casing.
- **Boot-time storage failures:** eliminated as a boot concern — boot no longer touches transcript storage at all (the old `try/catch` in `restoreCaptions` goes away with it). Quota errors remain an in-session-only concern (AC-3).
- **Demo mode:** same clean-slate boot; no demo-specific restore path.
- **Pair selection before Start:** a pre-Start pair change never surfaces old captions (it never did mid-session; now boot also shows none).

### Required test updates (Dev/QA, not regressions)
- `tests/app.boot.test.tsx` — the "App boot restore (issue #24, AC-2)" block (asserts 200 restored items) must be **replaced** with clean-boot assertions: with N stored transcripts, ready screen renders 0 caption items and `store.list()` still returns N (storage untouched).
- `tests/app.boot.test.tsx` — the toast test asserting `'Reloaded to free memory'` must assert the new wording `Restarted to free memory. Captions start fresh.`; the "no toast without marker" test keeps its negative assertion updated to the new string.

### Open Questions
- None. All decisions user-approved per Coordinator Notes (clean slate; storage-only transcripts; no new history UI; watchdog toast adjusted).

## Dev Implementation
- **Root Cause / Design Approach:** Both #24 restore call sites in `src/app/App.tsx` were removed per the approved clean-slate semantics: the boot effect no longer calls `setCaptions(restoreCaptions(pair))` (boot = zero captions, zero transcript reads, storage untouched), and the pipeline is seeded with `initialCaptions: []` so every session starts empty. Watchdog toast reworded to `Restarted to free memory. Captions start fresh.` (AC-4); marker/notice/suppression flows and all timings untouched. `listRecent`/`transcriptToCaption` kept in `src/session/transcripts.ts` and `restoreCaptions` kept as a module-level export in `App.tsx` (now taking the store as a parameter), each with the BA's test-only doc comment — no production consumer since #32; flag for cleanup when a history UI is scoped. Stale "restore path rehydrates the captions" comments updated in `App.tsx` and `memoryWatchdog.ts`.
- **Files Changed:** `src/app/App.tsx`, `src/app/memoryWatchdog.ts` (comment only), `src/session/transcripts.ts` (doc comments + stale limit comment), `tests/app.boot.test.tsx` (required update).
- **Tests Added & Executed:** `tests/app.boot.test.tsx` "App boot restore (issue #24, AC-2)" block replaced with "App clean boot (issue #32, AC-1)": demo mode + legacy single-key storage + Telegram mode (valid auth) each assert 0 rendered `ul.captions li`, 0 transcript-storage reads at boot (Storage.getItem spy), and storage still holding the full seeded history; toast tests now assert the new wording (positive + negative). Full suite `npx vitest run`: **36 files / 400 tests passed** (net +2: 1 restore test removed, 3 clean-boot tests added; recalc matches BA expectation of a green full suite). `tests/session.test.ts` (batching/quota/corrupt-chunk/legacy-migration/RESTORE cap), `tests/watchdog.test.ts` (#28) and all #24 in-session cap tests pass **unchanged**. Lint ✅, typecheck ✅, build ✅.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/33 (draft)

## QA Verification
- **Verdict:** PENDING
- **AC Verification Notes:**
- **Regression Suite Status:**
- **Failure Details (if FAIL):**
