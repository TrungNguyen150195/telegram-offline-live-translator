# GitHub Issue #10 — Ask before downloading language packs
- **Type:** Requirement (enhancement, small UX change)
- **Issue:** #10 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/10)
- **Branch:** rides on `feat/issue-2-real-wasm-engines` (stacked on unmerged PR #6; commits tagged `(#10)`, PR body updated with `Re #10`)
- **Current Stage:** DEV
- **BA Specification:** see issue #10 body (AC-DL-1..6). Design decisions at intake:
  - The consent point is wherever a download WOULD begin: (a) startSession with missing packs, (b) hotSwitchPair to a pair with missing packs. Fully cached → no prompt (AC-14 untouched). Offline+missing → existing behavior, no prompt.
  - Prompt UI: reuse the banner pattern (consistent with NeuralVoiceOffer) — pack list + total bytes + Download/Cancel buttons. A modal is NOT required.
  - Mechanism: extend the model-gate flow with a "plan-only" step — compute missing packs + total bytes WITHOUT downloading (packsReadyOrOffline already exists; manifest needed for sizes — fetch manifest is OK at plan time), surface a pendingConsent state, and on confirm run the existing ensure path. Keep the single-flight install dedupe (issue #9 fix) intact.
  - startSession/switchPair must wait for consent: start → prompt instead of starting; on Download → download → continue start automatically. Switch → prompt; on Cancel → stay on current pair (existing refusal semantics); on Download → download → complete switch.

## Dev Implementation (issue #10 — ask before downloading language packs)

### Plan-only step (AC-DL-1..6)
- `src/app/modelGate.ts` — new `PlannedPack` + `ModelPlan` + `planModelsForPair(deps, pair)`: cache-first, downloads NOTHING. Fully cached → `{ complete: true }` with ZERO manifest fetches (AC-DL-5/AC-14). Missing + online → fetches the manifest (sizes needed for the prompt) and lists the gaps + total bytes; no install is started (AC-DL-1). Missing + offline → `{ offline: true }` with NO prompt data — the existing non-blocking offline-banner behavior is preserved (AC-DL-6). Manifest HTTP failures / packs missing from the manifest → actionable `error` per the existing AC-15 taxonomy (no prompt in that case either). The plan step is unit-tested with a downloader that throws if ever invoked.

### App wiring
- `src/app/App.tsx`:
  - `startSession` now plans first: error → banner; offline → offline banner + start from cache (unchanged AC-14 path); missing+online → sets `pendingConsent { kind: 'start', pair, packs, totalBytes }` and returns WITHOUT downloading (AC-DL-1). The old body became `beginSession()` (ensure → engine selection → pipeline start), which the consent Download button calls after the download (AC-DL-2).
  - `switchPair(next, { skipConsent? })` plans before `hotSwitchPair`: missing+online → sets `pendingConsent { kind: 'switch', … }` and returns — the `finally` releases `switchingRef`/`switchingPair` while consent is pending (no dead-lock), the current session keeps running (AC-DL-4). Cancel → stay on the current working pair. Consent confirmed → `switchPair(next, { skipConsent: true })` runs the existing hotSwitchPair (its internal ensure is then a cheap cache hit; refusal/error semantics unchanged).
  - `confirmConsent()`/`cancelConsent()`; the consent banner replaces any previous pending consent (latest action wins); while pending, the LanguageSelector and Start button are disabled (Stop stays available — the running session is untouched).
- `src/app/components.tsx` — `DownloadConsent` banner (pack list + human-readable total size + Download/Cancel, `role="alertdialog"`, same styling family as NeuralVoiceOffer/offline banners).

### Kept intact (verified by existing + new tests)
AC-14 cache-first zero-fetch start; the offline-banner path; single-flight install dedupe (issue #9 fix — the consent download goes through the same ModelStore.install); error taxonomy (checksum/quota messages via gateErrorMessage); the neural TTS offer flow (unchanged); hotSwitchPair's contract (its own tests are unchanged and still pass).

### Tests (206 → 217; +11 in tests/download-consent.test.tsx)
- `planModelsForPair` (7): cached → complete + zero manifest fetches; missing+online → gap list with sizes + no download (throwing downloader); missing+offline → offline-degraded, no prompt data; manifest HTTP 500 → actionable error; pack absent from manifest → actionable error; planning never throws; corrupt cached pack → actionable error, no prompt data, corrupt entry evicted (next plan self-heals and lists the pack as missing).
- App start flow (4): Start with missing packs → consent prompt visible, zero pack downloads (AC-DL-1); Cancel → no download, start screen, prompt returns on retry (AC-DL-3); Download → progress + session starts automatically with no re-prompt (AC-DL-2); fully cached pair → zero prompts + zero downloads (AC-DL-5).
- App switch flow (1): hot-switch to a pair with missing packs → consent prompt with the pack list while the session keeps running; Cancel → still on the old pair with the session intact and nothing downloaded; confirm → download completes and the AC-8 switch lands without reload or re-prompt (AC-DL-4).

### Test-stability fix found while adding the flow tests
`ModelStore.load` re-verifies checksums via `crypto.subtle.digest`, which completes on Node's threadpool (a REAL macrotask) — single `setTimeout(0)` drains can race it under parallel test load. The affected test now waits on a predicate (`waitUntil`) instead of a fixed flush; suite is deterministic (8/8 full-suite runs green).

### Verification
- Gates local: lint ✅, typecheck ✅, test 217/217 ✅ (26 files), build ✅ (11.8 s). CI intentionally not watched.

## QA Verification (issue #10, heads `186f7a4` + `dadb538`) — PASS
- **Verdict: PASS** (all 6 ACs verified in a clean checkout; one non-blocking defect D1 found and fixed pre-merge).
- **Gates:** lint PASS · typecheck PASS · `npm test` PASS — **26 files / 218 tests** (3 consecutive green runs) · build PASS.
- **AC-DL-1..6 all PASS** (plan-only step with zero downloads before consent; cancel = no partial state; switch-consent keeps the working pair; cached pairs = zero prompts + zero network; offline+missing = unchanged no-prompt behavior).
- **D1 fixed (`dadb538`):** corrupt cached pack during planning → actionable "corrupted … retry" banner instead of silent failure; regression test incl. self-heal (corrupt entry evicted → next plan lists the packs as missing).
- **Coordinator E2E (real Chrome, fresh profile):** Start → prompt "This needs 2 model packs (tinyasr-de, bergamot-de-en) — ~68 MB" with ZERO downloads before consent; Cancel → nothing; retry → prompt again; Download → exactly 2 packs → session starts automatically.
- **Follow-ups (non-blocking):** distinct message when a CONSENTED download fails (currently degrades to the offline banner); PR #6 draft/ready wording in body.
