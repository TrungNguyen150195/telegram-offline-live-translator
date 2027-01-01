# GitHub Issue #65 — Offer lost to in-flight download race
- **Type:** Bug
- **Issue:** #65 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/65)
- **Branch:** `fix/issue-65-offer-race`
- **Current Stage:** BA

## BA Specification

- **Status:** READY

### Expected vs. Actual
- **Expected:** The session-start LLM pack offer (`maybeOfferNativeLlm(pair)`, fired right after `pipeline.start()`) must survive a concurrent in-flight download: when `downloadRef.current` is truthy at offer time, the offer is re-evaluated when that download settles — while the session is still running and the resolved LLM pack is still missing — instead of being silently dropped.
- **Actual (device-verified):** `maybeOfferNativeLlm` early-returns on `downloadRef.current` (`App.tsx:352`). The session-start call is `void`-ed and never retried, so a download in flight at session start permanently swallows the offer for that session. The user never sees the banner and the session stays on the fallback engine (Bergamot), which cannot do de->vi.
- **Affected components:** `src/app/App.tsx` (`maybeOfferNativeLlm` and its session-start / pair-switch call sites); the download-completion path must become a re-evaluation trigger. **Non-regression invariants:** #62 guard/teardown semantics (stale-banner teardown + `resetForPackChange` on override), #49 offer semantics (session-start decision via `shouldOfferNativeLlm`, session-scoped dismissal, no-offer-during-download, `resetForRetry` on failed install), AC-8 stale drop, #60 `setLlmMtPackOverride` exactly-once seam.

### Acceptance Criteria
- [ ] **AC-1 (transient download defers, does not swallow):** Given a live de<->vi session with the LLM pack missing and a download in flight at the moment `maybeOfferNativeLlm` first runs (e.g. the consent base-pack download still streaming), when that download settles, then the offer is re-evaluated and fires exactly once AFTER the download completes — provided the session is still running, the resolved pack is still missing, the guard has not been dismissed, and the app is online.
- [ ] **AC-2 (failure also re-evaluates):** Given the overlapping download FAILS (not completes), when it settles, then the offer is still re-evaluated under the same post-conditions as AC-1 — a failed download must not permanently suppress the session's only offer.
- [ ] **AC-3 (post-deferral decision is fresh, not replayed):** Given the deferred offer re-evaluates after the download settles, then the decision uses `shouldOfferNativeLlm` with CURRENT state (online flag, pack availability, guard `offerShown`/`dismissed`) — if the download installed the resolved pack, no offer fires; if the user dismissed in the interim, no offer fires; the offer never renders while `downloadRef.current` is still truthy.
- [ ] **AC-4 (#62 semantics preserved):** The #62 one-shot behavior is unchanged — visible stale banner teardown + guard reset in `applyLlmPackOverride`'s missing-pack branch, `tests/llm-offer-banner.test.tsx` green, exactly-one-banner invariant intact, `installNativeLlm`'s `downloadRef` in-flight guard intact.
- [ ] **AC-5 (#49 semantics preserved):** Session-start offer only while a session is running (`!pipelineRef.current` early return), session-scoped dismissal (`dismiss()` → no re-offer of the same pack this session), `resetForRetry()` on failed install, and non-LLM pairs / offline / flag-off / pack-available never offer — all byte-for-byte unchanged.

### Edge Cases & Non-Regression Scope
- Download completes while session still running → AC-1 fires (the primary defect sequence).
- Download fails → AC-2 (re-evaluation, not a one-shot consumed by the failed attempt).
- Session stopped before the download settles → no offer (the `!pipelineRef.current` gate holds; deferral does not outlive the session).
- Deferred re-evaluation collides with a NEW download starting → re-defer (never offer mid-download).
- Pair switched during the deferral → re-evaluate for the CURRENT pair only (the stale pair's offer must not fire).
- Non-regression scope: #62 banner-supersede test, #49 semantics, AC-8 stale drop, #60 exactly-once override seam. Out of scope: download pipeline internals, #44 instant start, consent flow, pack-consent behavior.

### Open Questions
- None blocking. Two minor points with recommended defaults (both safe to implement without further input):
  1. Whether a FAILED download should also trigger re-evaluation — recommended: YES (AC-2), symmetric with completion; a failure must not cost the session its only offer.
  2. Whether re-evaluation after a still-running NEW download should chain again — recommended: YES, bounded by the existing guards (each settlement re-evaluates; the offer fires only when all gates pass).

## Dev Implementation
- **Root Cause / Design Approach:** (to be filled by DEV) The session-start offer call is fire-and-forget (`void maybeOfferNativeLlm(pair)`) and `maybeOfferNativeLlm` early-returns on `downloadRef.current` (`App.tsx:352`) with no re-trigger when the download settles. Recommended direction per the issue's decided rule: re-evaluate the offer when the overlapping download settles (completion OR failure), gated by the existing `shouldOfferNativeLlm` decision, the session-running check, and the guard's offerShown/dismissed memo — not by replaying a stale decision.
- **Files Changed:** (pending DEV)
- **Tests Added & Executed:** (pending DEV)
- **GitHub PR:** (pending)

### Dev Implementation (DEV, commit 4d502b4)

- **Root cause (confirmed by trace + headless repro):** the download gate in `maybeOfferNativeLlm` silently DROPPED the evaluation; the only call site that can run mid-download (session-start, right after `capture.start()`) is fire-and-forget with no re-trigger. On device the overlap is real: the session-boot ASR download streams for seconds while its continuous progress events keep `downloadRef.current` truthy past the boot's own `setDownload(null)`.
- **Fix (hybrid (a)+(b) per the spec):**
  1. **Deferral, not drop:** `maybeOfferNativeLlm`'s download gate now records a pending deferral (`llmOfferDeferredRef`, only while `pipelineRef.current` is live — a deferral never outlives the session) and returns. The gate deliberately runs BEFORE the `canOffer()/offerShown/banner` memo checks: the memo can legitimately clear while the deferral is pending (`resetForRetry()` after a failed install), and the settlement re-evaluates everything fresh anyway.
  2. **Settlement re-fire (both outcomes):** new `settleLlmOfferDeferral()` — called in ALL download-settlement paths: `ensureModels` (success AND failure — covers session-boot, pair-switch and Bergamot-fallback gate downloads), `installNativeLlm` (failure branch AFTER `resetForRetry()`, and the success path), `installNeuralVoice` (success AND catch). It re-fires a pending deferral ONCE via `setTimeout(0)` — a macrotask, so the cleared download state reaches `downloadRef` (state → render → ref) before the fresh decision — running the FULL `maybeOfferNativeLlm` gate stack for `pairRef.current` (CURRENT pair only; a stale pair's offer never fires). If ANOTHER download is in flight at that moment, the evaluation re-defers and that download's settlement re-triggers (chained; the offer never renders mid-download) — both BA open questions implemented as recommended (YES/YES).
  3. **Pair-switch path (root-caused from the user's device evidence — the vi→de → de→vi toggle workaround still showed nothing):** the switch-tail re-evaluation ran AFTER `await hotSwitchPair(...)` with no protection — a switch that THREW after proceeding (e.g. the ASR engine failing to boot for the new pair; reproduced headlessly as an unhandled engine rejection) skipped the tail entirely. The tail now lives in the `finally`, gated by a `switchProceeded` flag so the consent-pending / plan-error early returns keep the pre-#65 no-tail semantics. Combined with (1)+(2), every toggle-tail evaluation that lands mid-download is deferred and re-fires at settlement.
- **Non-regression:** #62 semantics untouched (`applyLlmPackOverride`'s teardown + `resetForPackChange` byte-unchanged; `installNativeLlm`'s `downloadRef` in-flight guard intact); #49 session-start decision, session-scoped dismissal, `resetForRetry`, and the no-offer-during-download rule unchanged (the offer still never RENDERS mid-download — deferrals re-evaluate only after settlement); #60 exactly-once seam, AC-8 stale drop untouched.
- **Files Changed:** `src/app/App.tsx` (+~60/−9: deferral ref + gate rework, `settleLlmOfferDeferral`, 5 settlement call sites, switchPair finally), `tests/llm-offer-banner.test.tsx` (+4 tests + shared driver + gated-Downloader/getUserMedia harness).
- **Tests Added & Executed** (all in `tests/llm-offer-banner.test.tsx`, real `App` + `FakeLlamaBridge`; a gated REAL `Downloader` via its `decoder` seam holds a pack download mid-stream with the shared download state live, and a parked `getUserMedia` boots the session so the offer deterministically evaluates mid-download):
  1. `AC-1/AC-2: LLM pack download in flight at session-start offer time -> offer deferred, NOT swallowed; a FAILED download settle re-fires it exactly once (manifest bytes)` — **FAILS against the pre-fix head** (`timeout waiting for deferred offer re-fired`), passes post-fix.
  2. `AC-3: the download COMPLETES and installs the resolved pack -> the deferred offer re-evaluates fresh and does NOT fire (pack available)` — suppression lock (passes pre- and post-fix).
  3. `AC-1: a switch download in flight at session-start offer time -> the offer fires EXACTLY ONCE after the download completes (never mid-download)` — behavioral lock; passes pre-fix too (the pair-switch tail is the pre-existing accidental rescue for switch downloads — noted honestly), post-fix it passes via the deferral without duplication.
  4. `device toggle workaround (vi->de -> de->vi): the late offer survives BOTH switch-tail re-evaluations — exactly one banner, no duplicate` — **FAILS against the pre-fix head** (`timeout waiting for late offer re-fired`), passes post-fix.
- **Pre-fix proof:** `git stash` of the App fix → `npx vitest run tests/llm-offer-banner.test.tsx` → 2 failed / 3 passed; `git stash pop` → 5/5 pass. Full suite `npm test` 49 files / 608 tests green; `npm run lint`, `npm run typecheck`, `npm run build` all clean.
- **Honest scope notes / deviations:** (i) the #65 test manifest advertises a 5 MB 1.7B pack (the downloader preallocates advertised-size buffers; 1.28 GB is not feasible headlessly) — the asserted banner label is derived from THAT manifest entry, never hardcoded; the #62 test in the same file still asserts the real 2497280256 bytes. (ii) Test 3 is not a pre-fix discriminator (the pair-switch tail rescued the pre-fix flow); Tests 1 and 4 are. (iii) The harness needed two infra fixes: happy-dom has NO IndexedDB (the real cache degrades to a module-level memory map that leaks across tests in one file — mocked with a resettable equivalent) and the bare `class {}` Worker stub broke real ASR-engine calls (now a no-op-methods stub). (iv) The device console evidence (both probes supported) means the toggle-path blocker was NOT the probes; the two implemented root causes (mid-download swallow + thrown-switch skipped tail) are both covered, but a device re-verification is still required to confirm no third blocker (e.g. a stale natively-persisted 4B file making `packAvailable` true → 'pack-available' → correctly no offer).
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/66

## QA Verification
- **Verdict:** PENDING
- **AC Verification Notes:** (pending)
- **Regression Suite Status:** (pending)
- **Failure Details (if FAIL):** (pending)
