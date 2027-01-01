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

## QA Verification
- **Verdict:** PENDING
- **AC Verification Notes:** (pending)
- **Regression Suite Status:** (pending)
- **Failure Details (if FAIL):** (pending)
