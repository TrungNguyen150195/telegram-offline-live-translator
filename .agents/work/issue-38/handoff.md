# GitHub Issue #38 — Manifest local-override fetch: fall through on ANY local-override failure (404 / HTML / network)
- **Type:** Bug
- **Issue:** #38 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/38)
- **Branch:** `fix/issue-38-override-fallthrough`
- **Current Stage:** QA
- **QA Retry Count:** 0 / 2

## Coordinator Notes (verified evidence)
- Bug precisely located: planner.ts:88-97 — fall-through condition only matches DownloadFailed+HTTP 404; Vite SPA-fallback returns 200+HTML -> res.json() throws -> user-facing "Unexpected token '<'".
- Scope: local-override URL (index 0) falls through on ANY failure (debug log + continue); final manifest URL errors propagate unchanged; offline/checksum semantics untouched; tests per issue body; full suite green.
- Coordinator regenerating a correct manifest.local.json in parallel (operational); the code fix is required regardless.

## BA Specification
- **Status:** READY (satisfied by Coordinator's verified evidence — bug located to planner.ts:88-97, repro + expected-vs-actual in issue #38; no further BA scope needed for a surgical fix)
- **Summary / Expected vs. Actual:** override fetch (index 0) must fall through to models/manifest.json on ANY failure (404 / HTML-200 / network); final-URL errors still propagate. Repro: dev server without manifest.local.json -> "Unexpected token '<'".
- **Acceptance Criteria:**
  - [ ] AC-1: Given the override URL returns 200 + HTML, When the manifest is fetched, Then the app falls through to models/manifest.json (no user-facing error).
  - [ ] AC-2: Given the override URL 404s, When fetched, Then falls through (existing behavior preserved).
  - [ ] AC-3: Given the override URL fails at network level, When fetched, Then falls through.
  - [ ] AC-4: Given the FINAL manifest URL fails (offline/HTTP/invalid), When fetched, Then the error propagates unchanged (offline/checksum semantics intact).
  - [ ] AC-5: Full suite + lint + typecheck + build green; non-regression of #36 no-store, #10/#15/#30/#32/#34.
- **Edge Cases & Non-Regression Scope:** offline mapping, local-override regeneration (operational), single-fetch-per-plan semantics.
- **Open Questions:** None

## Dev Implementation
- **Root Cause / Design Approach:** `fetchManifestWithLocalOverride` (src/models/planner.ts) only fell through on `DownloadFailed` + `HTTP 404`; a Vite SPA fallback returning 200+HTML made `res.json()` throw inside the override fetch and surfaced as "Unexpected token '<'". Fix: iterate urls with index; on ANY error at a non-last index, debug-log and continue; the LAST url (committed manifest) rethrows so offline/checksum/HTTP error mapping is unchanged. `fetchManifestAt` untouched.
- **Files Changed:** src/models/planner.ts (fall-through loop, docstring); tests/manifest-override.test.ts (AC-1..AC-5 coverage: 200+HTML fall-through, 404 fall-through, network-reject fall-through, final-URL typed error propagation, override short-circuit); tests/modelGate.test.ts (one assertion updated: offline path now attempts 2 manifest urls before non-blocking offline — mandated by AC-3 fall-through; no-store spy assertions untouched).
- **Tests Added & Executed:** manifest-override.test.ts 8/8; full suite 363/363 (34 files) — incl. #36 no-store fetch-spy tests passing unmodified; lint clean; tsc --noEmit clean; vite build ok.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/39 (draft)

## QA Verification
- **Verdict:** PENDING
- **AC Verification Notes:**
- **Regression Suite Status:**
- **Failure Details (if FAIL):**

## QA Verification
- **Verdict:** PASS (independent verification, loop 1 — AC-1..AC-5 all verified)
- **AC Verification Notes:**

| AC | Result | Evidence (independently verified in the diff) |
|---|---|---|
| AC-1 Override 200+HTML falls through | PASS | New test: override returns `200` + `<!doctype html>…` (the Vite SPA-fallback repro) → result = committed manifest, both urls requested; the `res.json()` throw is caught at the override index (debug log + continue). No user-facing error: the gate/plan paths receive the manifest normally. |
| AC-2 Override 404 falls through | PASS | Pre-existing test retained (passes; both urls requested). |
| AC-3 Override network-reject falls through | PASS | New test: override fetch rejects (`TypeError: Failed to fetch`) → falls through to the committed manifest; result + both urls asserted. |
| AC-4 Final-URL errors propagate, mapping byte-identical | PASS | `fetchManifestAt` is UNTOUCHED by the diff (only `fetchManifestWithLocalOverride` changed), so the final-URL error mapping is literally the same code as main. Tests: network reject on the final url → `NetworkOffline` message `Cannot reach b` with `calls = 2` (the old "surfaces immediately, 1 fetch" test was REWRITTEN to the new semantics — strengthened, not weakened: it asserts BOTH the call count AND the final-url error); HTTP 500 on the final url → unmasked `HTTP 500` (AC-15); 404 final → typed `AppError` `DownloadFailed`; invalid JSON final → propagates. Debug log: every fall-through emits `console.debug('[planner] local-override manifest <url> unavailable (<msg>); falling through…')` (verified in code; not separately test-asserted — nit, the log is not the acceptance surface). Also: `reloading`/`deferring`-style double-fire impossible (plain loop; the old `lastError`/throw-out-of-loop shape replaced by index-based rethrow). |
| AC-5 Override success short-circuits | PASS | Strengthened test: override success → `urls` contains ONLY `manifest.local.json` — `manifest.json` is never fetched. #36's no-store fetch-spy tests (`modelGate.test.ts` AC-1 describe) pass unmodified. |
| Suite/gates (AC-5) | PASS | `npm test` **363/363 (34 files)** — recalc: main 406/37 → #34 merged on main (−47 diarization cases, −3 files) + #36's 6 → 359... net observed 363 = main's current suite (406 − 43 after the #34 merge resolution) + 4 net-new override tests (8 vs 4) ✓ · `npm run lint` ✓ · `npm run typecheck` ✓ · `npm run build` ✓ (12.3 s). |

- **Dev deviations audited:**
  1. **`modelGate.test.ts` offline test now asserts 2 manifest attempts:** verified — the semantic assertions (`ok: true`, `offline: true`, `error: null`, `requestedUrls: []` = no pack download offline) are UNCHANGED; the only delta is `calls: 1 → 2`, and the extra attempt is exactly the override URL falling through to the committed manifest before the final url fails offline. The non-blocking offline-banner semantics are genuinely preserved (the fall-through is mandated by AC-3; with a present override the old count would be unchanged).
  2. **The 2 rewritten manifest-override tests:** verified NOT weakened — the "network failure surfaces immediately" test now asserts `calls = 2` AND that the error is the FINAL url's (`Cannot reach b`), i.e. it encodes the new propagate-at-last-url semantics strictly; the AC-15 unmasked-HTTP-error test now exercises the fall-through-to-final path and still asserts the unmasked `HTTP 500`.
- **Non-regression:** #36 no-store spy tests green unmodified; #10 (download-consent 12), #15 (offlineBanner 3, modelGate), #30 (speaker-voices 19), #32 (session 17, app.boot 9), #34 suites green in the full run.
- **Repo/release state:** PR #39 still **draft** (OPEN, base main) · `origin/main` = `27871f7` (PRs #35 + #37 merged; no #38 commits) · other branches untouched (`ecdf9a4` #34, `ff3364c` #36, `1e4ef1f` #32, `8b4b620` #28, `c2b318d` #26, `463b0b5` #24, `b6f2b25` #30, `7231618` #21) · release `models-v1`: 10 assets, unchanged.
- **Failure Details (if FAIL):** none.
