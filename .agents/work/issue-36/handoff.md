# GitHub Issue #36 — Stale manifest served from browser HTTP cache (no no-store on manifest fetch; server sends no cache headers)
- **Type:** Bug
- **Issue:** #36 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/36)
- **Branch:** `fix/issue-36-manifest-freshness`
- **Current Stage:** QA
- **QA Retry Count:** 0 / 2

## Coordinator Notes (verified evidence)
- curl: :5173 sends Cache-Control: no-cache (correct); :8787 serves dist/ with NO cache headers (heuristic caching -> stale manifest across reloads/windows).
- Fix: client fetch { cache: 'no-store' } in modelGate.ts + planner.ts manifest paths (primary); server no-cache header for manifest.json (defense in depth). Do not break local-override or offline error mapping.

## BA Specification
- **Status:** READY
- **Summary / Expected vs. Actual:**
  - **Expected:** Every release-manifest fetch (`manifest.local.json` / `manifest.json`) is issued with `cache: 'no-store'`, and the static server responds to `GET /models/manifest.json` with `Cache-Control: no-cache`, so a freshly deployed manifest is picked up on the next reload instead of a heuristically cached stale copy.
  - **Actual:** Client manifest fetches pass no `cache` option (fetch default heuristic caching applies), and the server's static write-head path (`server/index.mjs`, single `res.writeHead(200, { 'Content-Type': ... })`) sends no cache headers at all. Verified via curl: `:8787` returns no `Cache-Control`; browsers may serve a stale manifest across reloads/windows.
  - **Root cause (code-level, confirmed):** All client manifest call sites funnel through one chokepoint — `fetchManifestAt()` in `src/models/planner.ts` (used by `fetchPackManifest` and `fetchManifestWithLocalOverride`, which serve `src/app/modelGate.ts` via `ensurePairModels` and `planModelsForPair`, plus the two direct call sites `src/app/App.tsx:254,269`). Fix is ONE line in `fetchManifestAt`: `fetchFn(url, { cache: 'no-store' })`. Server side is a header added on the one static `res.writeHead` path in `server/index.mjs`.
- **Acceptance Criteria:**
  - **AC-1 (client, fetch-spy assertion, both paths):** Given a fetch spy injected as `fetchFn`, when a manifest fetch runs through BOTH client paths — (a) `ensureModelsForPair`/`ensurePairModels` via `fetchManifestWithLocalOverride` and (b) `planModelsForPair` — then every issued request carries `cache: 'no-store'` (assert on the init argument captured by the spy). The chokepoint fix in `fetchManifestAt` must satisfy both; no per-call-site duplication.
  - **AC-2 (server header):** Given the production static server (`server/index.mjs`), when a client requests `GET /models/manifest.json`, then the 200 response includes `Cache-Control: no-cache` and `Content-Type: application/json`. Non-manifest static assets (html/js/css/wasm/png/svg/ico) keep their existing behavior (no added cache headers) — the header is scoped to `manifest.json` only.
  - **AC-3 (server non-regression):** Given the static-serving path, when a request attempts path traversal (e.g. encoded `/../` variants) or targets a missing file, then behavior is unchanged: traversal stays blocked and a 404 JSON (`{ ok: false, reason: 'not_found' }`) is returned; `/api/health` and `/api/validate` are untouched.
  - **AC-4 (local override unchanged):** Given `manifest.local.json` exists it is still preferred; a 404 on it still falls through to `manifest.json`; network failures and non-404 HTTP errors still surface immediately with exactly one fetch attempt (existing `tests/manifest-override.test.ts` semantics unchanged — `no-store` must not alter fall-through or error mapping).
  - **AC-5 (offline error mapping unchanged):** Given a network failure during a manifest fetch, modelGate still maps it to typed `NetworkOffline` behavior: non-blocking offline banner with cached packs (`ensureModelsForPair` -> `{ ok: true, offline: true }`) and no-consent offline plan (`planModelsForPair` -> `offline: true, missing: []`). Existing `tests/modelGate.test.ts` assertions pass unmodified.
  - **AC-6 (suite green):** `npm run typecheck`, `npm run lint`, and `npm test` pass with zero failures.
- **Edge Cases & Error States:** 404 fall-through from local override (AC-4); offline single-fetch semantics (AC-4/AC-5); path traversal & unknown static files (AC-3); non-manifest asset headers untouched (AC-2); offline-cache interplay — `no-store` must NOT disable the model cache (packs in IndexedDB via ModelStore are unaffected; only the HTTP manifest fetch changes).
- **Test Harness Decision (server header, task 3):** No HTTP-level server test harness exists — `server/index.mjs` calls `listen()` at import and hard-exits without `TELEGRAM_BOT_TOKEN`, making spawn-based HTTP tests heavyweight. Repo convention for server logic is pure modules in `src/server/*.ts` unit-tested in vitest node mode (`tests/validateInitData.test.ts`). **Decision:** extract a minimal pure helper, `src/server/staticHeaders.ts`, exporting a function that maps a static file path to response headers (MIME via the existing table + `Cache-Control: no-cache` iff the resolved path ends with `manifest.json`); wire it into the single `res.writeHead` call in `server/index.mjs`; test it as `tests/staticHeaders.test.ts` (plain vitest `describe/it`, node env — consistent with `validateInitData.test.ts`). Do NOT add supertest or spawn-based HTTP tests — over-engineering for one header.
- **Out of Scope:** cache headers for non-manifest static assets, service-worker caching strategy, CDN/proxy config, Vite dev server (:5173 already sends no-cache), retry/revalidation logic, changes to ModelStore/IndexedDB caching.
- **Non-Regression Scope:** in-repo suites for #10 (download-consent, modelGate), #15 (offline/error taxonomy — modelGate, offlineBanner),  #30 (speaker-voices),  #32 (session clean-refresh, app.boot) stay green. Issue #34 PR is in flight; its suites merge independently — no conflict expected (this fix = one-line client change in `planner.ts` + server header/helper; disjoint files).
- **Open Questions:** None

## Dev Implementation
- **Root Cause / Design Approach:**
  - Client: all manifest call sites funnel through `fetchManifestAt()` in `src/models/planner.ts`; changed the single fetch to `fetchFn(url, { cache: 'no-store' })`. This covers both client paths (modelGate `ensureModelsForPair`/`planModelsForPair` via `fetchManifestWithLocalOverride`, plus the direct `App.tsx` calls) with no per-call-site duplication. 404 fall-through for `manifest.local.json`, `NetworkOffline` mapping, and single-fetch-per-plan semantics are untouched (the option only bypasses HTTP caching).
  - Server: extracted pure helper `src/server/staticHeaders.ts` (`path -> headers`; MIME table moved verbatim from `server/index.mjs`; `Cache-Control: no-cache` iff the resolved path ends `/manifest.json`, so `manifest.local.json` and all other assets are unchanged). Wired into the single static `res.writeHead` in `server/index.mjs`; path-traversal guard, 404 JSON, `/api/*` untouched.
- **Files Changed:**
  - `src/models/planner.ts` — `no-store` init in `fetchManifestAt`.
  - `src/server/staticHeaders.ts` — NEW pure helper (`staticHeaders`, `STATIC_MIME`).
  - `server/index.mjs` — imports `staticHeaders`, removed local MIME table, single `res.writeHead(200, staticHeaders(filePath))`.
  - `tests/modelGate.test.ts` — new `manifest fetch freshness (issue #36, AC-1)` describe: fetch-spy asserts `cache: 'no-store'` on every request for both client paths (gate + plan), plus exact call counts.
  - `tests/staticHeaders.test.ts` — NEW vitest node-mode tests (manifest header + content type, scoped to `manifest.json`, non-manifest assets unchanged, MIME table).
  - `.agents/work/issue-36/handoff.md` — this update.
- **Tests Added & Executed:**
  - New: 2 AC-1 fetch-spy tests (modelGate.test.ts) + 4 staticHeaders tests = 6.
  - `npm test`: 37 files / 406 tests, all passing (AC-4 `manifest-override.test.ts` and AC-5 `modelGate.test.ts` suites green unmodified).
  - `npm run typecheck`, `npm run lint`, `npm run build`: all green; `dist/` rebuilt with the fix and left in place.
  - Live smoke (curl, port 18787): `/models/manifest.json` -> 200 + `Content-Type: application/json` + `Cache-Control: no-cache`; `/` -> no cache header (unchanged); missing file -> `{"ok":false,"reason":"not_found"}`; `/../../etc/passwd` traversal -> blocked 404; `/api/health` -> `{"ok":true}`.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/37 (draft)

## QA Verification
- **Verdict:** PENDING
- **AC Verification Notes:**
- **Regression Suite Status:**
- **Failure Details (if FAIL):**
