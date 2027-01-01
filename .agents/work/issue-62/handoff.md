# GitHub Issue #62 — Override re-offer suppression
- **Type:** Bug
- **Issue:** #62 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/62)
- **Branch:** `fix/issue-62-override-offer`
- **Current Stage:** ~~BA~~ → **DEV** (BA specification READY)
- **QA Retry Count:** 0 / 2

## BA Specification
- **Status:** READY

### Expected vs. Actual
- **Expected:** When `applyLlmPackOverride` resolves the session to a pack that is NOT installed, the app must offer THAT pack — even if an offer for a DIFFERENT pack was already shown or dismissed earlier in the session. An override to a different missing pack is explicit user intent and supersedes the earlier shown/dismissed state (decided business rule, not re-opened). A stale visible offer banner is replaced, not duplicated.
- **Actual (device-verified, iPhone 14 Pro Max):** After ANY LLM offer was shown this session, `NativeLlmOfferGuard.offerShown` stays `true` (only `resetForRetry` on install FAILURE clears it), and `maybeOfferNativeLlm` early-returns on `!guard.canOffer() || guard.offerShown`. Selecting the `Qwen3 4B` override (`llm-qwen3-4b-q4`, pack missing) therefore never fires the 4B offer: the engine stays on the fallback (`engine: Bergamot` badge) and translations continue without 4B. The dismissed case (`dismiss()` → `canOffer() === false`) suppresses identically (deviation #3 of PR #61).
- **Affected components:** `src/app/App.tsx` (`maybeOfferNativeLlm`, `applyLlmPackOverride`, `dismissNativeLlmOffer`), `src/app/nativeLlmOffer.ts` (`NativeLlmOfferGuard`); user flow: live de<->vi session → model picker override. **Non-regression invariants:** #49 offer semantics with no override involved (session-start offer, session-scoped dismissal, failed-install re-offer), #60 override seam fires exactly once per selection, AC-8 stale-drop on hot-switch.

### Fix Direction (from the issue, for DEV)
- In the missing-pack branch of `applyLlmPackOverride`: if the previously offered pack id differs from the newly resolved one, reset the guard's offered + dismissed state and fire the offer for the new pack (suggested: the guard learns a `lastOfferedPackId`; the App's `maybeOfferNativeLlm` must also clear/replace `nativeLlmOfferRef.current` when re-offering so a stale banner is replaced).
- Same-pack case keeps existing semantics: no re-offer spam after dismissal.
- Offer still must not fire while a download is in progress (`downloadRef.current`) or when the resolved pack is installed/available or offline (existing `shouldOfferNativeLlm` decision is unchanged — the override only moves WHICH pack is missing).

### Acceptance Criteria
- [ ] **AC-1 (shown-1.7B → override 4B):** Given a live de<->vi session where the 1.7B pack offer was already shown this session (`offerShown === true`, default pack `llm-qwen3-1.7b-q4` missing, 4B also missing), when the user selects the `Qwen3 4B` entry, then `applyLlmPackOverride` resolves `llm-qwen3-4b-q4`, resets the guard's offered memo, and the offer fires for the 4B pack (banner bytes/sha read from the manifest) — the session stays on the fallback engine until the user accepts.
- [ ] **AC-2 (dismissed-1.7B → override 4B):** Given the 1.7B offer was dismissed this session (`canOffer() === false`), when the user selects `Qwen3 4B` (pack not installed), then the guard's dismissed flag is reset for the pack change and the 4B offer fires. (Dismissal suppresses only re-offers of the SAME pack.)
- [ ] **AC-3 (override back to installed default):** Given an active override (any prior offer state), when the user selects the default entry (`onSelect(null)`) and the default 1.7B pack IS installed, then no offer fires; the engines re-select through the existing `rebuildEngineContext` + `switchPair` chain and the badge reverts to the default resolution (AC-60-3 unchanged).
- [ ] **AC-4 (stale banner replaced):** Given the 1.7B offer banner is currently visible, when the override to the missing 4B pack fires its offer, then exactly ONE offer banner is rendered and it describes the 4B pack — the stale 1.7B banner is replaced, never duplicated, and no second banner appears.
- [ ] **AC-5 (#49 non-regression, no override):** Given no override is involved, all existing offer semantics are unchanged: offer fires at session start when the pack is missing/online/plugin present; dismissal stays session-scoped (no re-offer of the same pack after dismissal); a FAILED install still resets the offered memo so the offer may re-fire; non-LLM pairs, flag-off, plugin-absent, pack-available and offline never offer.

### Edge Cases & Non-Regression Scope
- **Same-pack override:** selecting an override that resolves to the pack currently offered/dismissed → no re-offer (existing no-spam semantics; the resolution-unchanged early return in `applyLlmPackOverride` also applies when the resolved id does not change).
- **Back to default, default pack missing:** 1.7B offered/dismissed earlier → override 4B (4B offered) → override back to default with 1.7B still missing → per the decided rule applied symmetrically ("previously offered pack id differs from the newly resolved one"), the 1.7B offer fires again; the offer comparison must be against the LAST offered pack (guard state), which the symmetric rule already covers — no re-open of the decided rule.
- **Download in progress:** no new offer fires while `downloadRef.current` is non-null; the in-progress download completes under the existing #49 flow.
- **Manifest offline / pack absent from manifest:** offer silently does not fire, session continues on the fallback engine (existing catch path unchanged).
- **No live session:** `applyLlmPackOverride` with no running pipeline still only sets the override; the next session start re-resolves and goes through the normal session-start offer path.
- **Out of scope:** changes to `packIdsForPair` consent behavior, the #44 instant start, download/install pipeline internals, #60 override seam (`setLlmMtPackOverride` exactly-once), pair-switching semantics (AC-8), and re-offering after acceptance.

### Open Questions
None — the issue's decided business rule (different-missing-pack override supersedes shown/dismissed; same-pack keeps no-re-offer) plus its symmetric application to "override back to default while the default pack is missing" cover all cases above.

## Dev Implementation
- **Root Cause / Design Approach:** `NativeLlmOfferGuard` now records `lastOfferedPackId` at `markOffered` time and exposes `resetForPackChange(packId)`, which clears BOTH the `offered` memo and a prior `dismissed` flag whenever `applyLlmPackOverride` resolves a pack id different from the one the session already offered/dismissed. Same-pack selections keep the session-scoped no-re-offer rule (the method is a no-op when the pack id is unchanged). The App's `applyLlmPackOverride` missing-pack branch calls `resetForPackChange(requiredLlmMtPackId())` before `maybeOfferNativeLlm` re-fires for the new pack, so the stale visible banner is replaced, never duplicated.
- **Files Changed:** `src/app/nativeLlmOffer.ts` (pack-aware guard + resetForPackChange), `src/app/App.tsx` (missing-pack branch resets the guard before re-offering), `tests/native-llm-offer.test.ts` (+4 cases: pack change resets both flags, same-pack dismissal holds, 4B override after 1.7B shown, 1.7B → 4B re-offer after dismissal).
- **Tests Added & Executed:** `npx vitest run tests/native-llm-offer.test.ts` — 21/21 pass; full suite `npm test` — 48 files / 603 tests green; `npm run typecheck`, `npm run lint`, `npm run build` all clean.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/63
- **QA Verification:** pending (stage QA)
