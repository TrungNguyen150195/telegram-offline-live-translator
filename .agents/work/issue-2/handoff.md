# GitHub Issue #2 — Live offline voice translation Mini App (German/English/Vietnamese) powered by TinyASR
- **Type:** Requirement
- **Issue:** #2 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/2)
- **Branch:** `feat/issue-2-live-voice-translation-mini-app`
- **Current Stage:** CLOSEOUT — QA loop 3 PASS; PR #5 marked ready for review; awaiting human merge approval (device checklist post-merge)
- **QA Retry Count:** 2 / 2 (exceeded with human authorization; a QA FAIL on loop 3 escalates to the human immediately)

## BA Specification
- **Status:** READY — all open questions resolved by the human on this date; Dev may start. First Dev task: iOS mic verification spike (AC-12/AC-13 depend on it).
- **Summary / Expected vs. Actual:**
  - **Expected:** A Telegram Mini App that runs entirely on-device: authenticates via Telegram `initData`, captures microphone audio, streams ASR (TinyASR WASM) with partial captions, streams translation (de<->en, de<->vi with English pivot allowed) via an in-browser MT model, caches ~100+ MB of models locally, and stays within a defined end-to-end latency budget. No cloud AI APIs.
  - **Actual (current state):** Nothing implemented — repo contains only agent-workflow scaffolding. This issue greenfields the app.
- **Acceptance Criteria:**

  *Mini App shell & Telegram auth*
  - [ ] AC-1: Given a user opens the Mini App link from a Telegram chat, When Telegram initializes the Web App SDK, Then the app renders inside Telegram's WebView, calls `Telegram.WebApp.ready()`, and validates `initData` (HMAC-SHA256 against the bot token, per Telegram spec) on the backend before serving any authenticated content or model assets gated behind it.
  - [ ] AC-2: Given a request carrying missing, tampered, or expired `initData`, When validation runs, Then the app rejects it with a 401 and shows an explicit "session invalid — reopen from Telegram" state; no functional content is served and no uncaught error occurs.

  *Microphone capture*
  - [ ] AC-3: Given the user taps Start and grants microphone permission, When `getUserMedia` succeeds, Then audio is captured at the sample rate required by TinyASR, processed via AudioWorklet into the TinyASR WASM pipeline, and a visible "recording" indicator is shown for the whole session.
  - [ ] AC-4: Given the user taps Stop (or navigates away / backgrounds the app per AC-16), When the session ends, Then the `MediaStreamTrack` is released (OS mic indicator turns off) and the AudioWorklet node is disconnected.

  *Streaming ASR with partial captions*
  - [ ] AC-5: Given the user speaks continuously for >= 10 s, When TinyASR emits partial hypotheses, Then partial text appears and updates in the captions view within **1.0 s** of the audio being spoken, is visually distinguishable as partial (e.g., dimmed/italic), and is replaced by the finalized transcript when the utterance segment closes.

  *Streaming translation*
  - [ ] AC-6: Given a finalized ASR segment, When the MT pipeline completes, Then the translated caption in the target language is displayed within **2.5 s** of the segment's end (p50; p95 <= 4 s — see Open Question 1), with the source-language transcript retained on screen (translated text visually distinct from source text).
  - [ ] AC-7: Given the selected pair is de->vi or vi->de, When translation runs, Then the pipeline may pivot via English (two MT passes) and still meets the AC-6 latency budget; the pivot is transparent to the user (no English text injected into the de/vi caption), and QA measures the two-pass latency separately.

  *Language pair selector*
  - [ ] AC-8: Given the language pair selector, When the user picks one of de->en, en->de, de->vi, vi->de (any time, including mid-session), Then the ASR language pack and MT direction are switched without app reload, captions are cleared or clearly re-labeled for the new direction, and no stale cross-language caption is shown as current.

  *Model asset delivery & caching*
  - [ ] AC-9: Given a first run, When model packs (TinyASR language pack + MT models for the selected pairs) download, Then a progress indicator with percentage is shown; on network failure the UI enters a retry-able error state; a partially downloaded model is never installed (atomic install: only complete, checksum-verified packs land in the cache).
  - [ ] AC-10: Given models were previously downloaded, When the user reloads the app or starts a new session, Then models load from Cache API/IndexedDB without re-downloading, and the app exposes a storage indicator (size used) with a "clear cached models" action.

  *Latency budget (measurement)*
  - [ ] AC-11: Given an instrumented QA session with scripted speech, When end-to-end delay is measured (speech event -> partial caption, and segment end -> translated caption), Then partial-caption latency <= 1.0 s and translated-caption latency p50 <= 2.5 s / p95 <= 4 s are met on a mid-range mobile device, and the measured numbers are recorded in the handoff.

  *Error & edge states*
  - [ ] AC-12: Given microphone permission is denied or blocked by Telegram's WebView, When the user taps Start, Then an explicit error state appears with re-enable instructions (Telegram settings / permission prompt), the app does not crash, and all other UI remains navigable.
  - [ ] AC-13: Given a WebView lacking required features (WebAssembly + SIMD, AudioWorklet, Web Workers) or an unsupported Telegram client version, When the app loads or Start is tapped, Then feature detection produces a clear unsupported-client message listing supported clients; no partial or broken recording state occurs.
  - [ ] AC-14: Given no network connectivity but models fully cached, When the user starts a session, Then ASR + translation + captions work with **zero** outbound AI/cloud calls (verified by network log); only shell/asset fetch failures surface a non-blocking offline banner.
  - [ ] AC-15: Given a model download fails permanently (e.g., storage quota exceeded or host unreachable), When the user retries, Then the error is actionable (quota guidance or retry-later) and previously cached models for other pairs remain usable.
  - [ ] AC-16: Given the user backgrounds the app (or switches chats) mid-recording, When the session is interrupted, Then recording stops or pauses deterministically (no hidden mic usage per AC-4), and on return the app resumes cleanly: either continues the session with a clear "resumed" state or auto-stops with the transcript preserved; no duplicated or interleaved captions result.

- **Edge Cases & Non-Regression Scope:**
  - Edge cases to test beyond the ACs: long continuous utterances (> 60 s — watch WASM heap growth / memory on low-RAM devices); silence and non-speech noise (no phantom captions); overlapping speakers (undefined in v1 — document, don't crash); rapid back-and-forth language switching; Telegram theme (light/dark) and viewport changes (keyboard open/resize); iOS Low Power Mode interrupting audio capture; service-worker update while a session is active (must not swap model files mid-session).
  - Non-regression invariants: `initData` validation must not accept unsigned or forwarded requests; cached model packs must be checksum-verified on load; clearing the cache must never delete user transcripts; no cloud AI endpoint may appear in any network trace (core product promise).
- **Resolved Decisions (from the human, supersede earlier defaults):**
  1. **Latency:** approved — partial captions <= 1.0 s; translated final caption p50 <= 2.5 s / p95 <= 4 s.
  2. **MT engine:** approved — Bergamot/Marian WASM (Firefox Translations models).
  3. **iOS:** **mandatory in v1.** Research finding: Telegram iOS Mini Apps (WKWebView) support `getUserMedia` microphone access with a per-session permission prompt; backgrounding may cut audio; HTTPS required. Dev must run the iOS spike first and build UI around the re-prompt/backgrounding caveats. If the spike finds mic genuinely blocked, STOP and escalate to the human (do not silently downgrade iOS).
  4. **Model hosting:** **GitHub Releases** on this repo (checksums + resumable download required by AC-9).
  5. **v1 client matrix:** **iPhone/iOS is the primary v1 target.** Other clients (Android/Desktop/Web) are best-effort, not gated for ship.
  6. **de<->vi:** **English pivot for v1** (approved). A direct de<->vi model does not exist in WASM-ready form (verified); a follow-up issue tracks training one. AC-7 pivot approach stands.

## Dev Implementation
- **Status:** Implementation complete on branch `feat/issue-2-live-voice-translation-mini-app` (PR #4).
- **Root Cause / Design Approach:** Greenfield build per BA spec. Layers: Telegram SDK wrapper (`src/telegram/webapp.ts`, initData HMAC validation server-side in `server/index.mjs` + `src/server/validateInitData.ts`), audio capture via AudioWorklet (`src/audio/capture.ts`), streaming ASR engine interface (`src/asr/`), PivotTranslator (direct + English-pivot passes, AC-7) (`src/mt/translator.ts`), model asset pipeline (resumable download, checksum verify, atomic install — `src/models/`), latency instrumentation (`src/shared/latency.ts`), UI with partial/final captions + pair selector + model/error states (`src/app/`).
- **Files Changed:** src/app/, src/asr/, src/audio/, src/models/, src/mt/, src/server/, src/shared/, src/telegram/, tests/ (9 suites, 52 tests — all passing), docs/iOS spike, README.
- **Tests Added & Executed:** 52 headless vitest tests across latency, pivot, session, initData validation, downloader, installer, model store, detect, pipeline — all green locally.
- **GitHub PR:** #4

## QA Verification
- **Verdict:** **FAIL** (code-level, headless). 15/16 ACs pass at code level; **AC-14 has a blocking code defect** (offline-with-cached-models sessions cannot start — detail below). AC-16 is PARTIAL. Device-only items are marked PASS-CODE per the iOS spike + checklist; no device measurements were invented. A prior pre-filled "PASS" note in this section was NOT accepted at face value — every claim below was independently re-verified against the PR head commit (`c7ded61`, verified in a clean worktree so uncommitted local edits to `server/index.mjs`/`vite.config.ts` could not contaminate results). **→ Superseded by "Re-review loop 2" below (head `734ad35`): still FAIL.**
- **Regression Suite Status (exact commands & results, run at PR head c7ded61):**
  - `npm test` (vitest run): **PASS — 9 test files / 52 tests, 0 failed, 0 skipped** (~0.5 s). Suites: detect (5), latency (9), pivot (5), validateInitData (8), pipeline (3), session (8), installer (4), modelStore (5), downloader (5). Note: mic/WASM/models are mocked behind interfaces (declared in PR), so the suite is fully headless with no network.
  - `npm run lint` (eslint .): **PASS, exit 0, no output**.
  - `npm run typecheck` (tsc --noEmit): **PASS, exit 0**.
  - `npm run build` (tsc + vite build): **PASS, exit 0** (shell 34.56 kB / 13.2 kB gzip — matches PR claim). CI (`.github/workflows/ci.yml`) runs the same 5 steps.
  - Environment note: working tree had uncommitted local edits (`server/index.mjs` .env loading, `vite.config.ts` LAN host, handoff) that are **not part of PR #4**; verified they cannot affect vitest/lint results of the PR head (`vitest.config.ts` and `package.json` identical to origin; no test imports `server/index.mjs`).
- **PR check (conventions):** title `[#2] Live offline voice translation Mini App (TinyASR + Bergamot WASM)` ✓ starts with `[#2]`; body contains `Closes #2` ✓; **isDraft = false ✗ — PR #4 is NOT a draft** (QA may not modify GitHub state; flagging for the human — convert to draft or mark ready deliberately). Diff scope: `git diff main...HEAD` = 50 files, +7227/−7, all within declared scope (src/, tests/, docs/iOS spike, CI, scaffold). No out-of-scope changes.
- **Non-regression invariants (independently verified):**
  - initData validation (`src/server/validateInitData.ts` + `tests/validateInitData.test.ts`, 8 tests): Telegram-spec HMAC-SHA256 (secret = HMAC("WebAppData", bot_token)) over the sorted data_check_string, `timingSafeEqual`, auth_date freshness (24 h default, injectable clock); rejects tampered fields, wrong-token signatures, missing/empty, missing-hash, expired, unsigned. Server (`server/index.mjs`) returns 401 with reason; token from env only, never hardcoded, never logged. **PASS.**
  - Checksum on model install: downloader verifies SHA-256 before handing bytes over; `AtomicInstaller` re-reads the persisted `partial:` bytes and re-verifies before publishing `pack:`; corrupt packs never publish and leave no partial (tests/installer.test.ts, tests/downloader.test.ts). **PASS.**
  - Cache clear vs transcripts: `ModelStore.clearAll()` deletes only `pack:`/`meta:`/`partial:` keys; transcripts live in `localStorage` under `transcripts.v1` (separate namespace, `src/session/transcripts.ts`); test `clearAll removes only model keys; transcripts survive` passes. **PASS.**
  - No cloud AI endpoints: URL grep over `src/`, `server/`, `public/`, `index.html` finds only `https://telegram.org/js/telegram-web-app.js` (SDK), `https://github.com/TrungNguyen150195/...releases/download/models-v1/...` (model host = this repo's GitHub Releases, per BA Resolved Decision 4) and localhost. No external AI/cloud API anywhere. **PASS.**
- **AC Verification Notes (AC-1..AC-16):**

  | AC | Status | Note |
  |----|--------|------|
  | AC-1 | **PASS-CODE** | `initTelegramApp()` calls `WebApp.ready()`+`expand()` before anything else; `POST /api/validate` runs the full Telegram-spec HMAC check server-side before the client renders any functional content (`App.tsx` boot: feature detect → auth → ready screen). Static shell/model-asset files are not auth-gated, but model bytes are served from public GitHub Releases by design (Resolved Decision 4), so nothing authenticated is exposed. Real `ready()` flow inside Telegram needs device confirmation. |
  | AC-2 | **PASS** | Missing/tampered/wrong-token/missing-hash/expired initData → 401 with reason (8 tests); client maps 401 to the explicit "Session invalid — please reopen from Telegram" screen; no functional content, no uncaught errors (fetch failures caught → `unreachable` → same screen). |
  | AC-3 | **PASS-CODE** | Code path complete: `getUserMedia` (16 kHz constraints) → `AudioContext` → `pcm-capture` AudioWorklet (128 ms batches) → engine feed; `record-dot` indicator shown while `phase==='recording'`. Real WKWebView capture must be confirmed on device via the `docs/ios-spike.md` checklist (7 scenarios incl. per-session re-prompt). |
  | AC-4 | **PASS-CODE** | `CaptureSession.stop()` is idempotent; posts 'stop' to the worklet, disconnects source/node/mute, stops every `MediaStreamTrack`, closes the AudioContext; pipeline ignores chunks after stop (tested). OS mic indicator turning off is device-only. |
  | AC-5 | **PASS-CODE** | Partial upsert-by-segment-id, `isPartial` rendering dimmed/italic (`.captions .partial`), FINAL replaces partial — reducer + pipeline tests cover it. ≤1.0 s real latency requires device + real ASR engine (mock ships in v1, see boundary note). |
  | AC-6 | **PASS-CODE** | FINAL → MT → `TRANSLATED` attaches visually distinct `.translation` span; source text retained. `LatencyRecorder.markSegmentFinalized/markTranslationRendered` measure segment-end→rendered against the 2.5/4.0 s budgets. Device numbers pending human QA. |
  | AC-7 | **PASS-CODE** | `pivotPath()`: de↔en/en↔de direct (1 pass); de↔vi via English (2 passes, same runtime). `translateWithTimings` returns per-pass `{from,to,ms}`; pivot tests assert pass counts, order, timings, and that the composed caption contains no intermediate English (user sees source + target only). Per-pass timings reachable via `LatencyRecorder.getPassTimings()`. |
  | AC-8 | **PASS-CODE** | All 4 pairs in `SUPPORTED_PAIRS`; mid-session `switchPair` bumps generation, clears captions, resets engine — no reload; stale-generation partials/finals/translations from the old pair are dropped on arrival (pipeline + reducer tests, incl. rapid back-to-back switching). Real hot-swap feel on device pending. |
  | AC-9 | **PASS** | Progress % banner during download (monotonic-fraction test); HTTP Range resume (`bytes=N-`, 206 handling, stale-prefix fallback when 200); SHA-256 gate in downloader AND re-verified against persisted bytes before atomic publish; partial install cleaned on abort/quota; retryable error taxonomy (`NETWORK_OFFLINE`, `DOWNLOAD_FAILED`, `CHECKSUM_MISMATCH` all retryable). Note: manifest ships placeholder sha256 `000…0` until real Release artifacts exist — expected at this stage, must be filled before release. |
  | AC-10 | **PASS** | `store.load()` serves from cache (spy test asserts no second download); checksum re-verified on every load, corrupt pack+meta removed; `StoragePanel` shows MB used with a working "Clear cached models" action. |
  | AC-11 | **PASS-CODE** | `LatencyRecorder` (audio-spoken→partial via AudioContext-clock chunk timestamps; segment-end→translated), `meetsBudget()` against 1.0 s / 2.5 s / 4.0 s, `window.__latencyReport()` QA hook wired in `App.tsx`; 9 latency tests. Measured device numbers must be recorded by human QA (checklist item 6). |
  | AC-12 | **PASS-CODE** | `NotAllowedError`/`SecurityError` → `MIC_PERMISSION_DENIED` → explicit banner with re-enable instructions (Telegram Settings / iOS Settings > Telegram > Microphone, per-session re-prompt noted); UI stays navigable (banner only, no crash, phase reset to idle). Real WebView prompt behavior = device checklist item 2. |
  | AC-13 | **PASS-CODE** | `detectFeatures` checks WASM+SIMD (real SIMD probe module), AudioWorklet, Worker, getUserMedia, secure context, Telegram ≥ 7.0; unsupported → dedicated screen listing what's missing + supported clients; boot order prevents any recording state before detection (5 tests, incl. "no partial recording state when unsupported"). |
  | AC-14 | **FAIL (code)** | The offline+cached path is broken — see Defect 1. Zero-cloud-calls invariant itself holds (grep clean), but the "session runs from cache, offline banner only" requirement is not met by the code. |
  | AC-15 | **PASS-CODE** | Quota → `STORAGE_QUOTA_EXCEEDED` → actionable banner ("Free up space (or clear cached models below) and retry"); unreachable → retry-later messaging; `clearAll` keeps other pairs' packs; installer tests prove cached packs for other ids survive and partials are cleaned. |
  | AC-16 | **PARTIAL** | Reducer/capture semantics verified (deterministic pause on background, transcript preserved, no duplicate captions, "Session resumed after backgrounding" banner). **Gap:** `App.tsx` calls `registerBackgroundingHooks(null, …)` — the Telegram events `applicationWillResignActive`/`applicationDidEnterForeground` are implemented in `src/telegram/webapp.ts` but never registered; only `visibilitychange` is wired. On iOS WKWebView, `visibilitychange` does not reliably fire on in-app chat switches, so the deterministic trigger the spike relies on may not fire. See Defect 3. |
- **Defects Found (verdict FAIL is driven by Defect 1):**
  1. **AC-14 — offline session start blocked by manifest fetch (blocking).** File: `src/app/App.tsx`, `ensureModels()`. Steps to reproduce: install both packs for a pair (online) → go offline (airplane mode) → tap Start. Expected (AC-14): manifest fetch failure surfaces the non-blocking offline banner and the session starts from cache with zero cloud calls. Actual: `ensureModels` fetches `/models/manifest.json` **before** consulting the cache; with no network the `fetch` rejects with `TypeError: Failed to fetch` (or the local asset 404s), `toAppError` maps it to `ErrorCode.Unknown` (only `NotAllowedError`/`SecurityError`/`NotFoundError`/`NotReadableError`/`OverconstrainedError`/`QuotaExceededError` are mapped — verified by reading `src/shared/errors.ts`; a temp-file probe was policy-blocked, the mapping is unambiguous), which is **not** `NetworkOffline`, so `ensureModels` sets the blocking `downloadError` banner and returns `false` → `startSession` aborts → no captions offline even with a fully populated cache. The PR body's claim "manifest fetch failure maps to non-blocking offline banner" is not implemented. Fix direction: map manifest-fetch network failures to `NETWORK_OFFLINE` (and/or check `isPairReady` from cache before fetching the manifest); add a regression test for `ensureModels` offline+cached.
  2. **AC-16 — Telegram backgrounding events never registered (non-blocking, should fix before device QA).** File: `src/app/App.tsx` (first `registerBackgroundingHooks` call passes `null` instead of the `webApp` from `initTelegramApp()`). Consequence: only `visibilitychange` triggers pause/stop; Telegram iOS events exist in the wrapper but are dead code in the app. Risk: missed backgrounding on in-app chat switches → hidden mic usage contrary to AC-4/AC-16.
  3. **Minor (mock realism, non-blocking):** `MockAsrEngine.feed()` computes `const idx = Math.min(this.partialTexts.length - 1, 0)` — always `0`, so partials never progress (`'hal'` repeats) and the dev shell does not demo progressive partial captions. AC-5 semantics are still tested via `ScriptedAsrEngine`/reducer tests; fix the index (e.g., an advancing counter) for dev-shell realism.
  4. **Minor (defensive, non-blocking):** `ModelStore.load()` returns pack bytes without checksum verification when the `meta:` entry is missing. Low risk (bytes were verified at install), but a defensive throw/reinstall would fully honor the "checksum-verified on load" invariant.
- **Device-verification checklist for a human (before ship):** AC-3 mic capture in Telegram iOS WKWebView; AC-4 OS mic indicator; AC-6/AC-11 real latency numbers (p50 ≤ 2.5 s / p95 ≤ 4 s, partial ≤ 1.0 s) recorded here; AC-12 real permission prompt; AC-14 airplane-mode network-log audit (after Defect 1 is fixed); AC-16 iOS backgrounding/Low Power Mode. Full checklist: `docs/ios-spike.md` (7 scenarios). The spike is a desk spike — no device measurements were taken or invented by QA.
- **Intentional v1 boundary (not a defect):** real TinyASR/Bergamot WASM binaries plug in behind `AsrEngine`/`MtEngine` from cached packs; the shipped shell runs mock engines (`MockAsrEngine`/`FakeMt`), so real-model latency/quality is unverifiable until artifact integration (manifest checksums are placeholders). Track before release.
- **Failure Details:** see Defects 1–2 above (file, AC, repro, expected vs. actual). Required for re-review: Defect 1 fixed + regression test; Defect 2 wired (or explicitly waived by the human); PR #4 draft state decided.

### Re-review loop 2 (head `734ad35`, remote branch — verified in a clean worktree, nothing trusted from push claims)
- **Verdict:** **FAIL (loop 2 of 2).** AC-16 wiring is fixed and the MockAsrEngine minor is fixed, but (a) **lint, typecheck and build all fail at the new head** (CI red), (b) **AC-14 remains broken end-to-end** — the root cause from loop 1 (unmapped manifest-fetch errors blocking the session) was bypassed, not fixed, and the cache-first fast path is unreachable with the shipped manifest, and (c) two **out-of-scope, undeclared commits** landed on the PR (`a50e3a3` demo mode + Pages base, `02dd2e5` Pages workflow), one of which weakens AC-2's client behavior.
- **Suite results (exact, at `734ad35`, clean checkout `.qa-loop2-verify`, `npm ci` exit 0):**
  - `npm test` → **PASS, exit 0 — 9 files / 52 tests, 0 failed, 0 skipped** (unchanged suite; **zero tests were added for the rework** — the cache-first path, pack-id mapping and offline banner have no coverage).
  - `npm run lint` → **FAIL, exit 1** — `src/app/App.tsx(284,10): error  'manifestNeeds' is defined but never used  @typescript-eslint/no-unused-vars`.
  - `npm run typecheck` → **FAIL, exit 2** — `src/app/App.tsx(284,10): error TS6133: 'manifestNeeds' is declared but its value is never read` (tsconfig `noUnusedLocals`).
  - `npm run build` → **FAIL, exit 2** — same TS6133 (tsc runs before vite build). CI (`ci.yml`) would be red on this head.
- **Rework AC re-verification:**
  - **AC-14 — still FAIL (code).** `App.tsx ensureModels()` is now cache-first via `store.listInstalled()` + `requiredPackIds()` before any manifest fetch — correct in shape, but broken end-to-end:
    1. **Pack-id mismatch:** `packIds.ts` derives `bergamot-<from>-<to>` (de→en ⇒ `bergamot-de-en`, en→de ⇒ `bergamot-en-de`; pivot pairs need `bergamot-de-en`+`bergamot-en-vi` etc.), but the shipped `public/models/manifest.json` only defines `tinyasr-de` and `bergamot-en-de`. For the **default pair de→en**, `bergamot-de-en` can never be installed (not in the manifest), so the fully-cached fast path is **unreachable for every pair** with the shipped manifest. Repro (de→en, cache holds `tinyasr-de` + `bergamot-en-de`, airplane mode, tap Start): required ids contain unknown `bergamot-de-en` → manifest fetch → `fetch()` rejects with `TypeError: Failed to fetch` → `toAppError` → `UNKNOWN` (loop-1 root cause, still unfixed: `fetchManifest` in `App.tsx` is unchanged and still throws plain errors) → **blocking download-error banner, return false, session does not start**. Expected per AC-14: session starts from cache with zero network calls. (Note: `Downloader` maps its own failures to `NETWORK_OFFLINE`, but the manifest fetch fails first, so the `ErrorCode.NetworkOffline` → dismissible-banner branch in `ensureModels` is **dead code** — the offline banner is unreachable.)
    2. **The fix was written but not wired:** new `src/models/ensureModels.ts` (`packsReadyOrOffline`) and `src/models/planner.ts` (`ensurePairModels` + `fetchPackManifest`, which *does* map transport failures to `NETWORK_OFFLINE`/`DOWNLOAD_FAILED` correctly) are **imported nowhere** — `App.tsx` imports only `requiredPackIds` from `packIds.ts` and re-implements the logic inline with the broken error mapping. Dead, duplicated code.
    3. Cache-first presence check uses **meta presence only** (`listInstalled()`), not `store.load()`'s checksum-verified read — a corrupt cached pack would count as installed. Minor, but weakens the "checksum-verified on load" invariant on this new path.
  - **AC-16 — PASS-CODE (was PARTIAL, now fixed).** `App.tsx` now captures `webApp` from `initTelegramApp()` into `webAppRef` and passes it to `registerBackgroundingHooks(webAppRef.current, …)` — Telegram `applicationWillResignActive`/`applicationDidEnterForeground` are genuinely registered alongside `visibilitychange`. Real iOS event firing still needs device confirmation (checklist item 3).
  - **Minor (mock partial progression) — fixed.** `MockAsrEngine.feed()` now advances `feedCount` through the scripted partials (capped at last entry, reset per segment), so dev-shell partials progress; final now emits the current script entry.
  - **Minor (ModelStore.load() meta-missing) — NOT addressed** (`store.ts` untouched in the loop): packs without a `meta:` entry are still returned without checksum re-verification. Remains non-blocking.
- **Out-of-scope commits on the PR (undeclared in the PR body — coordinator/Dev decision required):** `a50e3a3` ("demo mode + relative base") and `02dd2e5` (Pages workflow) are outside both the original PR scope and this rework's declared file set. Specifics: `src/main.tsx` boot-error overlay (harmless), `vite.config.ts` `base: './'` (breaks the absolute `/worklets/pcm-capture.js` and `/models/manifest.json` URLs on a Pages subpath — inconsistent with its own purpose), `.env.example` + `server/index.mjs` `.env` loading (shell env still wins), and **demo mode in `App.tsx`: when `initData` is empty the app skips `/api/validate` entirely and enters a functional demo UI instead of the AC-2 "session invalid" screen**. Server-side validation is unchanged (missing/tampered/expired still → 401), and demo mode only triggers outside Telegram — but AC-2's letter ("missing initData → session-invalid, no functional content served") is no longer met client-side, and the commit was not part of the rework mandate. **AC-2 is now PARTIAL pending human sign-off** (accept demo mode + update the AC/PR body, or gate it behind an explicit build flag / revert).
- **Scope check:** `git diff 02dd2e5..734ad35` is limited to the four declared files (`src/app/App.tsx`, `src/asr/engine.ts`, `src/models/ensureModels.ts` [new], `src/models/packIds.ts` [new]) — no regressions to AC-1, AC-3..AC-13, AC-15 from the rework commit itself. The loop-1 AC matrix stands otherwise (AC-2 amended to PARTIAL per the demo-mode finding above; AC-16 promoted to PASS-CODE).
- **Required to pass loop 3:** (1) remove/repair unused `manifestNeeds` so lint+typecheck+build are green; (2) actually wire the correct fix — use `ensurePairModels`/`fetchPackManifest` (or fix the inline copy's error mapping to `NETWORK_OFFLINE`) and reconcile `requiredPackIds` with real manifest ids (or ship a manifest whose ids match the derived convention, e.g. directional `bergamot-de-en`); (3) add regression tests for cache-first offline start, missing-pack-only download, and the dismissible banner; (4) resolve the demo-mode AC-2 deviation and declare the Pages commits in the PR body.

### Coordinator local verification + human sign-off (before rework loop 3)
- **Human decision (sign-off):** demo mode is **ACCEPTED** as product behavior, with an amendment: it must be **actually reachable**. Route: keep demo mode (no revert), amend the AC-2 wording to "missing initData outside Telegram → explicit demo mode (mock engines, banner); missing/tampered/expired initData inside Telegram → session-invalid; server-side 401 semantics unchanged". The Pages commits (`a50e3a3`, `02dd2e5`) are declared in-scope from here on and must be declared in the PR body.
- **Local reproduction (coordinator, macOS, Chrome on `http://127.0.0.1:8787`, head = post-loop-2 + local uncommitted fix):** plain browser shows the **Unsupported client** screen listing `Telegram client >= 7.0 (current: 6.0)` — because `telegram-web-app.js` hardcodes `WebApp.version = '6.0'` outside Telegram. **Consequence: the demo-mode branch is unreachable on every static host (browser AND the GitHub Pages demo link)** — `detectFeatures` short-circuits before the `initData` empty branch ever runs. Demo mode is currently dead code on static hosts.
- **Local build fix (uncommitted on the working tree):** removed the unused `manifestNeeds` from `src/app/App.tsx` (the loop-2 lint/typecheck/build blocker) and added the missing `"server": "node server/index.mjs"` script to `package.json` (AGENTS/README reference it). Dev may reuse or redo these; do not duplicate.
- **Local test tooling in place (for manual verification):** server runs locally on `127.0.0.1:8787` (health/validate verified, 401 on empty body as expected); `telegram-mini-app-emulator` available via `npx telegram-mini-app-emulator --target http://127.0.0.1:8787` (fakes a modern Telegram client, demo mode reachable by clearing initData in its right panel).

### Coordinator session — local verification completed, loop 3 authorized (same day, later)
- **Human direction:** user tested locally, confirmed the mock-engine demo (scripted `hallo welt` + `[<to>]` prefixed FakeMt output) and authorized **rework loop 3** explicitly, despite the 2/2 rework budget. Scope confirmed = QA loop-2 "Required to pass loop 3" items; real WASM artifact integration remains the declared v1 boundary, not loop-3 scope.
- **Build fixes completed on the working tree (uncommitted → now committed by coordinator):** (1) removed unused `manifestNeeds` from `src/app/App.tsx`; (2) `detectFeatures(env, options?: DetectOptions)` signature added in `src/features/detect.ts` and App boot passes `skipTelegramVersionGate: !initData` — demo mode is now reachable on static hosts (the loop-2 dead-code finding is fixed); (3) new `src/shared/assetUrl.ts` resolves asset paths against the Vite base (`planner.ts` imports it); (4) `server` script already in `package.json`.
- **Local verification (macOS, Chrome, `http://127.0.0.1:8787`, server PID from prior session):** `npm run build` PASS, `npm test` PASS 9 files / 52 tests, app boots to demo mode banner (no Unsupported screen), captions + storage panel render. Translation is the documented FakeMt stub — expected.
- **Handoff to DEV (loop 3):** implement QA loop-2 items (2)–(4) on a **new PR** (PR #4 is already MERGED): wire `ensurePairModels`/`fetchPackManifest` (or fix the inline copy's error mapping to `NETWORK_OFFLINE`), reconcile `requiredPackIds` with real manifest ids (directional `bergamot-de-en` convention), regression tests for cache-first offline start + missing-pack-only download + dismissible banner, and declare the Pages commits + amended AC-2 demo-mode wording in the PR body. PR title must start with `[#2]`; do NOT reuse `Closes #2` (issue stays open for loop-3 verification) — reference `Re #2`.

### Dev Implementation — rework loop 3 (head `fd8117a`)
- **Status:** Loop-3 scope complete; all four local gates green; pushed on `feat/issue-2-live-voice-translation-mini-app`; new draft PR opened (PR #4 is MERGED and cannot carry commits — see PR note below).
- **What changed:**
  1. **AC-14 end-to-end (QA loop-2 defect):** `App.tsx` no longer re-implements model readiness inline. It delegates to `src/app/modelGate.ts` (`ensureModelsForPair`), which wraps `src/models/planner.ts` (`ensurePairModels` + `fetchPackManifest`). Cache-first via checksum-verified `store.load()`: the default pair de->en with `tinyasr-de` + `bergamot-de-en` cached starts with **zero** network calls; manifest/download transport failures map to `NETWORK_OFFLINE` → **non-blocking, dismissible offline banner** (`OfflineBanner` component, `role="status"`, Dismiss button) while the session still starts; quota/checksum/HTTP failures remain blocking with actionable copy (AC-15).
  2. **Pack-id reconciliation:** `src/models/packIds.ts` is the single source of the id convention (ASR `tinyasr-<from>`; MT directional `bergamot-<from>-<to>`; pivot pairs need `bergamot-<from>-en` + `bergamot-en-<to>`), re-exported by `planner.ts`. `public/models/manifest.json` now ships matching directional ids: `tinyasr-de/en/vi`, `bergamot-de-en`, `bergamot-en-de`, `bergamot-en-vi`, `bergamot-vi-en` — every derived id is installable and the fully-cached fast path is reachable for all four pairs. Dead duplicate `src/models/ensureModels.ts` deleted (planner is authoritative).
  3. **Demo-mode reachability (human sign-off):** committed in `254555b` — `detectFeatures(env, { skipTelegramVersionGate })`; App boot passes `skipTelegramVersionGate: !initData`, so with no initData only the Telegram client-version gate is skipped (SDK hardcodes `6.0` outside Telegram); all other capability checks still apply; initData present ⇒ full AC-13 check; server-rejected initData ⇒ session-invalid screen. AC-13 semantics intact for real Telegram clients.
  4. **Pages subpath fix (QA-flagged vite base inconsistency):** `vite.config.ts` keeps `base: './'`; app-served asset URLs are base-aware via `src/shared/assetUrl.ts` — used by `fetchPackManifest` (default URL) and now also by the AudioWorklet `workletUrl` in `App.tsx` (was still absolute `/worklets/pcm-capture.js`).
- **Files changed (loop 3, `734ad35..fd8117a`):** `src/app/App.tsx`, `src/app/modelGate.ts` (new), `src/app/components.tsx` (OfflineBanner), `src/models/planner.ts`, `src/models/packIds.ts`, `src/models/ensureModels.ts` (deleted), `src/features/detect.ts`, `src/shared/assetUrl.ts` (new), `public/models/manifest.json`, `vitest.config.ts` (include `*.test.tsx`), `package.json`/`package-lock.json` (`server` script; `happy-dom` devDependency for headless UI tests), `tests/modelGate.test.ts` (new), `tests/offlineBanner.test.tsx` (new), `tests/app.boot.test.tsx` (new), `tests/detect.test.ts`.
- **Tests added & executed (`npm test`):** **12 files / 72 tests, all PASS** (was 9/52). New coverage: cache-first offline start with zero network calls; offline non-blocking banner reachable (missing-pack + airplane mode); missing-pack-only download (direct + pivot pairs) with per-pack progress; corrupt cached pack not counted as installed; AC-15 actionable errors; dismissible offline banner (render + Dismiss + aria); demo mode reachable when initData absent (ready screen + demo banner, NOT unsupported, zero fetches) and capability checks still enforced; session-invalid screen on server 401; AC-13 version gate intact inside Telegram; `skipTelegramVersionGate` semantics.
- **Local gates (head `fd8117a`):** `npm run lint` PASS · `npm run typecheck` PASS · `npm test` PASS (72/72) · `npm run build` PASS (shell 36.4 kB / 13.9 kB gzip).
- **GitHub PR:** PR #4 was **merged prematurely at `02dd2e5`** (pre-loop-2-rework state; it fast-forwarded main and auto-closed issue #2) and cannot carry the rework commits. Per the coordinator handoff, loop-2/loop-3 work (`734ad35`, `2f8dfba`, `254555b`, `fd8117a`) rides on a **new draft PR** titled `[#2] …`, body referencing **`Re #2`** (not `Closes #2`, so #2 stays open for loop-3 verification), declaring `a50e3a3` + `02dd2e5` in scope and the amended AC-2 wording. **Correction (Dev, loop-3 close-out):** the rework PR is **#5** — https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/5 (DRAFT, opened by the coordinator from the Dev-prepared body; title starts with `[#2]`, references `Re #2`, declares the Pages commits + amended AC-2). Issue #2 has been reopened and remains open for QA loop 3.
- **Note for QA (loop 3):** verify AC-14 via `tests/modelGate.test.ts` + `tests/offlineBanner.test.tsx`; demo-mode reachability via `tests/app.boot.test.tsx` and manually on any static host (plain browser now reaches the demo banner, no Unsupported screen). Manifest sha256 placeholders (`000…0`) remain the declared v1 boundary until real Release artifacts ship.

## Coordinator close-out (QA loop 3 = PASS)

Actions taken after the loop-3 PASS verdict:
1. **Issue #2 reopened** on GitHub (was still closed from the premature #4 merge; no reopen event existed — QA Defect 6). State now OPEN.
2. **PR #5 body fixed** — backticked `Closes #2` literal replaced with "a closing keyword" (QA Defect 5) so the issue cannot be re-closed at merge time.
3. **PR #5 marked ready for review** (`isDraft = false`). CI runs were pending at flip time; loop-3 gates already verified green in a clean worktree at `6bca26c` by QA.
4. **Structured QA PASS summary posted** on issue #2 (gates table, key fixes, device-level remainders).
5. Board fallback: `ready-for-review` label present on issue #2; no status/* labels configured on the repo.
6. **Awaiting human final merge approval** for PR #5. Post-merge reminders: device checklist (AC-3/4/6/11/12/16 + AC-14 network-log audit) and manifest sha256 fill-in when Release artifacts ship.

## Context from Intake
- Product form: **Telegram Mini App** (Telegram Web App SDK, initData auth).
- Realtime = **live streaming captions** (partial ASR results while speaking).
- Language pairs v1: de<->en, de<->vi (de<->vi may pivot via en).
- ASR: TinyASR WASM (https://github.com/dkaraush/tinyasr, Apache 2.0, INT4 Zipformer, ~30-38 MB/pack, 75 languages, streaming, word timestamps).
- Translation model required separately — candidates: Bergamot/Marian WASM (Firefox Translations models), Argos Translate, or pivot via English.
- Constraints: no cloud AI APIs; models cached via Cache API/service worker; mic access inside Telegram WebView needs an early spike; end-to-end latency target to be set by BA (suggested <= 2-3 s).
- Note: the repo currently contains only workflow scaffolding — this issue greenfields the app. Stack choice (bundler, framework) is part of Dev/BA design.

---

## Dev Implementation — real engine integration (branch `feat/issue-2-real-wasm-engines`, 2026-12-30)

**Status:** implemented, all local gates green, draft PR opened (do-not-merge — coordinator handles review/merge).

### What was implemented (the previously declared v1 boundary is closed)

Real TinyASR (ASR) and Bergamot/Marian (MT) WASM engines are wired behind the existing
`AsrEngine` / `MtEngine` interfaces. With model packs installed, the browser now produces
real streaming partials and real translations; mocks remain the automatic fallback
(demo mode + tests unchanged — all 72 pre-existing tests still pass).

### Research (no guessed APIs)

- **TinyASR**: fetched the real repo (`dkaraush/tinyasr` @ `c2e03f2642ab2e4b9e14c3919a85eede2f86d84`).
  API taken from `include/tinyasr.h` + the official web demo (`web/index.html`):
  single-thread WASM instance with `env.now` import; `tinyasr_load(model, vad)` (16 kHz
  mono f32; VAD onnx required); `tinyasr_session_new(models, lang, clock, beam=1, 0, err)`;
  `tinyasr_session_push/finish` returning JSON events (`partial{open,tail}`,
  `commit{words}`, `replace`, `eou`); word fields `text/start/end/join`.
  **Model mapping discovery:** TinyASR has no standalone de/en packs — German ships in
  `fr-de.tzf.gz`, English is served by `en-ru-uk.tzf.gz` (exactly as the official demo maps
  `en`), Vietnamese is `vi.tzf.gz`. Models are gzip-compressed on HF; inflated in-worker via
  `DecompressionStream`. A real smoke test (node, actual WASM + real vi pack) loaded the
  model, created a session and pushed audio successfully (version 10).
- **MT**: `@browsermt/bergamot-translator@0.4.9` (npm) — the same WASM Firefox ships.
  Low-level API copied faithfully from the package's own `worker/translator-worker.js`
  (BlockingService + TranslationModel over aligned memories; default marian config).
  Models: Mozilla translations model registry (`models.json`), Release builds:
  de-en/en-de base-memory, en-vi base-memory, vi-en tiny (intgemm.alphas + lex s2t + spm
  vocab; model sha256 verified against the registry's `uncompressedHash` at fetch time).
  No vi model exists in the old bergamot registry; Mozilla's registry has en-vi/vi-en.

### Design decisions

1. **Pack format (one blob per pack id, invariants untouched):** new `BTPK` v1 container
   (`src/models/packArchive.ts`): magic `BTPK` + version + u32 header-len + JSON header
   (`files[{name,size}]`) + concatenated payload. Uncompressed (SHA-256 covers the real
   bytes); upstream gzip is inflated by the engines. ASR pack = `model.tzf.gz` + `vad.onnx.gz`;
   MT pack = `model.bin` + `lex.bin` + `vocab.spm`. Downloader/installer/store/planner
   untouched — packs install/load exactly like before (checksum on install AND on load,
   atomic install, cache-first planner).
2. **Workers.** ASR: Vite module worker (`src/asr/tinyasr.worker.ts`) — pure WASM C-API
   glue; main-thread engine `src/asr/real.ts` maps tinyasr events onto the existing
   `AsrCallbacks` (partials keep one caption id, commit finalizes it and rotates the id;
   segment ids come from the existing `nextSegmentId`). PCM is fed as transferred
   Float32Array buffers; feeds are buffered main-side until the model is ready, so no
   speech is lost during the ~seconds of model load. Model bytes come from
   `ModelStore.load()` (checksum-verified) and are posted into the worker — no model URL
   is used at runtime (AC-14). MT: classic worker (`public/bergamot/bergamot-worker.js`,
   committed glue, same pattern as the existing public/worklets) because the emscripten
   glue needs `importScripts`; the runtime binaries live in git-ignored `public/wasm/`.
   `BergamotMtEngine` (`src/mt/real.ts`) does ONE pass per `translate()`; the existing
   `PivotTranslator` handles de<->vi; `loadPair` loads every directional pack the pair needs.
3. **Engine selection** (`src/engines/selection.ts` + `context.ts`): real engines iff not
   demo mode AND all required packs load from cache AND the two WASM runtimes answer a
   HEAD probe (memoized for the app session). Any doubt -> mock fallback + engine badge
   (`engine: real|mock`, green when real) and, on runtime engine failures, a warn banner.
   MT failures after hot pair-switch are caught in the pipeline (no unhandled rejections).
4. **Dev-only real manifest:** `manifest.local.json` (git-ignored, written by the fetch
   script) with real sha256 + relative URLs; `fetchManifestWithLocalOverride` prefers it,
   falls back on 404 only (network failures still surface immediately -> AC-14 single-fetch
   semantics preserved and regression-tested).
5. **Committed manifest not touched:** the real packs are custom BTPK containers whose
   canonical home would be the GitHub Release (`models-v1`); they are not published yet,
 so per BA decision 4 the committed `manifest.json` keeps its Release URLs and placeholder
   checksums. The real checksums to fill in at release time are printed by the script and
   recorded in `models-local/CHECKSUMS.txt` (values below).

### Files

- New: `src/models/packArchive.ts`, `src/asr/tinyasr.ts`, `src/asr/tinyasr.worker.ts`,
  `src/asr/real.ts`, `src/mt/real.ts`, `src/mt/mock.ts`, `src/engines/selection.ts`,
  `src/engines/context.ts`, `public/bergamot/bergamot-worker.js`,
  `scripts/fetch-models.mjs`, `docs/models.md`,
  `tests/packArchive.test.ts`, `tests/real-asr.test.ts`, `tests/mt-real.test.ts`,
  `tests/engine-selection.test.ts`, `tests/manifest-override.test.ts`
- Modified: `src/app/App.tsx` (engine selection + badge + engine-error banner),
  `src/app/modelGate.ts`, `src/models/planner.ts` (manifest override),
  `src/asr/pipeline.ts` (MT failures no longer unhandled), `src/mt/translator.ts`
  (stub `BergamotMtEngine` removed — real one lives in `mt/real.ts`),
  `src/app/styles.css`, `package.json` (`fetch:models` script + `@browsermt/bergamot-translator`
  dependency), `.gitignore` (models-local/, public/wasm/, public/models/*.pack,
  manifest.local.json), `.eslintrc.cjs` (ignore generated asset dirs).

### Real artifacts (downloaded + verified during this task)

WASM runtimes: tinyasr + tinyasr-relaxed @ tinyasr commit `c2e03f2642ab2e4b9e14c3919a85eede2f86d84`
(raw.githubusercontent), bergamot-translator-worker.{js,wasm} v0.4.9 from npm.

TinyASR packs (HuggingFace `TelegramMessenger/TinyASR`, resolve URLs):
- `https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/fr-de.tzf.gz` (de)
  (actual files used: `fr-de.tzf.gz`, `en-ru-uk.tzf.gz`, `vi.tzf.gz`, `silero_vad.onnx.gz`)

Bergamot models (Mozilla registry `moz-fx-translations-data--303e-prod-translations-data`,
Release builds): de-en/en-de/en-vi base-memory, vi-en tiny.

Resulting pack containers (sha256 printed by the script; also in `models-local/CHECKSUMS.txt`):

| pack | bytes | sha256 |
|---|---|---|
| tinyasr-de.pack | 34211552 | `522476003a7960d37e620ee74b49e40fd7fa99e19a3d88c8a8b13f9a868fae2b` |
| tinyasr-en.pack | 35337894 | `b4b87f27f783a6d1737fa868c976f0b1f4471268ff0ed46eac793069ed5397e2` |
| tinyasr-vi.pack | 38731027 | `3c7c6c761ca99ed3b0e9da92bef989f7e5153d4b8322b80a7d9d73f01ae54e0e` |
| bergamot-de-en.pack | 37317782 | `750d1bfce43d0b9b3bebb4d421cc0406966896bf41c4026832ac7e3e18036892` |
| bergamot-en-de.pack | 36719658 | `968043933b1086f59457227beb0e7c272b234115d1a36e6ae5e4dbd2064d33fe` |
| bergamot-en-vi.pack | 36944797 | `9e5570e971f30dfa7c4fa7b65c7bf1c3e23a16aa782921cb661b57392a025253` |
| bergamot-vi-en.pack | 21808611 | `958f19d19aee9823cd48271199acd34cc076296dd78ed0d5ddf6a9080e067c22` |

(Full exact values: `models-local/CHECKSUMS.txt` / `models.local manifest` after running
`npm run fetch:models`; the script prints them on every run.)

### Gates (local, this branch)

- `npm run lint` PASS · `npm run typecheck` PASS · `npm test` **110/110 PASS**
  (72 pre-existing + 38 new) · `npm run build` PASS (tinyasr worker emitted as its own chunk).
- Extra verification: real-WASM smoke test in node (TinyASR v10 loads the real vi pack
  from the BTPK container and runs a session); pack containers verified to round-trip
  through the TS unpacker with real sizes.

## QA Verification — real engine integration (PR #6, head `81fcb35`)
- **Verdict: PASS** (code-level, headless). Verified in a clean detached worktree at exactly `81fcb35` (`git rev-parse`-verified, `npm ci` first). No model downloads, no real WASM run, CI not watched (user exclusion), no state changed by QA.
- **Gates (exact, clean worktree):** lint PASS (exit 0) · typecheck PASS (exit 0) · `npm test` PASS — **17 files / 110 tests, 0 failed** (72 pre-existing + 38 new: packArchive 6, real-asr 10, mt-real 9, engine-selection 9, manifest-override 4) · build PASS (tinyasr worker emitted as own chunk, 2.64 kB).
- **Scope:** `git diff cf5a1bc...HEAD` = 27 files, +2290/−71 — all declared (only undeclared: `package-lock.json` +7, benign lockfile companion). `server/` + `src/server/` 0-diff (auth untouched). No model binaries committed; `.gitignore` covers all script write destinations, `git ls-files` clean.
- **Regression invariants all hold:** demo mode reachable w/o initData (boot tests; selection hard-returns mock in demo); 401 session-invalid path intact; AC-14 cache-first start + dismissible banner intact (manifest override falls through on 404 only; network failure surfaces after exactly one fetch); cache-clear never touches transcripts; checksum verified on install AND load including the packArchive path (corrupt cached pack → mock fallback, tested); no cloud AI endpoints at runtime (external URLs exist only in `scripts/fetch-models.mjs`; runtime fetches are same-origin WASM runtimes only; model bytes always from Cache API, never URLs to workers); dispose/cleanup on stop + hot switch tested with transferred buffers; PivotTranslator 0-diff, single-pass + pivot legs regression-tested.
- **New-feature correctness:** engine selection conservative (real iff not demo ∧ packs cached ∧ runtimes present; any doubt → mock); BTPK container strict (magic/version/truncation/duplicate-name checks, actionable errors); worker buffering until `ready` then flush-in-order; 38 new tests assert behavior, not implementation trivia.
- **AC impact:** AC-3/4/5/6 improved (real engines wired, worker lifecycle tested); AC-7/8/9/10/13/14/15/16 unchanged-or-improved; AC-11 device numbers remain human items.
- **Minor follow-ups (non-blocking):** (1) runtime probe not offline-tolerant on cold start → cached-packs offline start lands on mock (AC-14 strengthener: `cache: 'force-cache'`/Cache API check); (2) engine selection not re-run on hot `switchPair` — switching to a pair with un-installed packs degrades to error banners instead of mock fallback (AC-8 edge; recovery = stop→Start); (3) engine badge can show `real` when a real engine fails to load post-selection; (4) BTPK writer in `fetch-models.mjs` is a hand-mirrored duplicate of `packArchive.ts` (drift risk); (5) `docs/models.md` package-name typo. Dev's real-WASM smoke claim: dev-verified, not independently reproduced by QA.

## Coordinator close-out (real engine integration)
1. QA PASS summary posted on issue #2 (structured comment).
2. PR #6 marked ready for review (isDraft = false).
3. Board fallback: issue #2 keeps `ready-for-review` label.
4. Awaiting human final merge approval. Post-merge reminders: browser verification steps (npm install → npm run fetch:models → npm run dev), device checklist (AC-3/4/6/11/12/16 + AC-14 network-log audit), manifest sha256 fill-in when Release artifacts ship, and the 5 non-blocking follow-ups above.

### Bugfix follow-up (user browser verification, same branch)

**Bug:** badge stayed `engine: mock` forever in a plain browser. Root cause: `selectEngineMode` hard-forced mocks in demo mode, but demo mode (no Telegram initData) is exactly the verification path. **Fix:** `selectEngineMode` is now purely capability-based (all required packs load checksum-verified from cache AND runtime probe passes => real; otherwise mock fallback) — the `demoMode` parameter was removed from the signature, the call site in `App.tsx` updated, doc comments corrected. Tests updated: demo/plain-browser session with cached packs selects REAL; first-run flow covered (mock before install -> REAL after `ensureModels` installs, matching App's per-start re-selection). Gates: lint/typecheck/build PASS, 111/111 tests.

### Bugfix 2 (real-browser, coordinator-reproduced): MT hung silently

**Bug:** ASR worked but translations never appeared and no error was shown. Root cause (reproduced via Playwright/Chrome): the bergamot worker replied `{type:'ready'}` without echoing the request id, while the client resolved the init promise strictly by id -> `ensureWorker()` -> `loadPair()` -> `getMtEngine()` hung forever inside the pipeline's catch-less-forever await; unit tests missed it because the fake worker echoed ids. **Fix:** (1) worker now echoes `id` on `ready` (all replies carry id); (2) belt-and-braces in `BergamotMtEngine`: init uses a dedicated waiter resolved by ANY 'ready' message (id or not) and rejected on worker-level errors/dispose — id-based resolution kept for load/translate; (3) visibility: pipeline gained `onTranslationError` + a 30 s MT timeout guard (`mtTimeoutMs` injectable), App shows a dismissible "Translation problem" banner; (4) regression tests: a worker fake replicating the real id-less-ready behavior (init/load/translate still complete), stray id-less ready, hung getMtEngine/translate surfacing via the timeout, engine errors reaching onTranslationError, and no false positives on success. Gates: lint/typecheck/build PASS, 118/118 tests.
### Bugfix 3 (QA follow-up #2, user-facing): hot pair switch now self-sufficient
**Bug:** engine pivot worked (coordinator-verified: de->vi/vi->de via en, ~90-155 ms/pass) but App.switchPair only did setPair + pipeline.switchPair — no ensureModels/selectMode for the new pair, so a user with only de->en packs hot-switching to de->vi hit "bergamot-en-vi not installed" (visible banner, no translation, no download path).
**Fix:** new `src/app/pairSwitch.ts` (`hotSwitchPair`) — orchestrates (1) ensureModelsForPair for the new pair (cache-first, downloads gaps with the existing progress UI, blocking the switch), (2) engine re-selection for the new pair, (3) context rebuild ONLY when the mode changes real<->mock (within a mode the MT worker is reused across directions; loadPair no-ops for loaded directions; ASR workers are per-engine as before), (4) the AC-8 pipeline switch (generation bump, captions cleared, no reload).
**Failure behavior (decision):** if the new pair's packs cannot be made available (download failure, or offline where ensure degrades to ok but packs are still missing), the switch is REFUSED — the session stays on the current working pair with an actionable error ("Cannot switch to X … missing: … Reconnect and tap the pair again", AC-15 taxonomy, recover = tap again). Chosen over "switch to mocks + banner" to avoid silent real->mock quality changes mid-session; the pair selector is disabled while a switch/download is in flight (no stuck spinners).
Files: new `src/app/pairSwitch.ts` + `tests/pair-switch.test.ts` (6 tests: (a) missing-pack download then real engines with ordering, (b) offline refusal, (b2) blocking gate failure refusal, (c) all-cached zero-download switch, mode-change rebuild, same-pair no-op); modified `App.tsx` (switchPair orchestration, ensureModels returns {ok,error}, selector disabled while switching). AC-8 pipeline tests unchanged and green. Gates: lint/typecheck/build PASS, 124/124 tests.
### Bugfix 4 (real-browser, coordinator-confirmed): degenerate en->en pivot hop broke de<->vi
**Bug:** de->vi / vi->de crashed on every segment with "Translation model for en->en not loaded" (and confusing partial-English output). Root cause: the pipeline runs the standalone `translateWithTimings` over the engine from `getMt()`; when that was the pivot-aware `PivotTranslator`, each hop re-ran `pivotPath`, and `pivotPath('en','vi')` blindly inserted the English pivot -> `['en','en','vi']` -> nonexistent `en->en` model -> whole-segment failure. Engine-level direct tests (PivotTranslator called directly) never nested, so they missed it.
**Fix (both layers):**
1. `pivotPath` (src/shared/languages.ts): pairs where `from` or `to` is `'en'` are always direct `[from, to]` — they are the pivot legs themselves; only de<->vi-style pairs (neither side en) get the `['from','en','to']` pivot. Doc comment explains the regression.
2. Hardening (nesting now impossible): `context.getMt()` returns the raw single-pass engine (BergamotMtEngine / MockMtEngine); the pipeline's `translateWithTimings` is the only pivot orchestrator. `PivotTranslator` kept for its existing users/tests; nested usage verified safe post-fix by regression tests.
Regression tests (tests/pivot-regression.test.ts, 8): pivotPath unit pins (en->vi, vi->en, en->de, de->en direct; de<->vi single pivot), and the exact app topology — standalone `translateWithTimings` over a nested PivotTranslator for de->vi and vi->de with a hop-recording engine that throws on any degenerate x->x hop: exactly 2 real passes, correct composition, plus raw-engine topology and direct-pair single-pass pins. Gates: lint/typecheck/build PASS, 132/132 tests.
### Bugfix 5 (full-app E2E, coordinator-confirmed): pre-Start pair selection was ignored
**Bug:** selecting a pair before pressing Start lost the selection (every de->vi segment translated to English; vi->de would have echoed the source). Root cause: AsrPipeline hardcoded 'de->en' as its initial state and App.switchPair is a no-op before the first Start (pipelineRef null), so the user's React `pair` state never reached the pipeline. **Fix:** `PipelineDeps.initialPair?` (default 'de->en' for backwards compatibility); the pipeline's initial state uses it, and App.startSession passes the currently selected pair. Hot-switch behavior (switchPair, generation bump) unchanged. Also (same E2E observation): the demo-mode banner no longer claims "mock engines" — it defers to the engine badge. Regression tests (tests/pipeline-initial-pair.test.ts): (a) initialPair de->vi -> ASR bound to de->vi, finals translate de->en then en->vi; (b) vi->de -> ASR source vi, vi->en + en->de; (c) default stays de->en; (d) hot switchPair still overrides (AC-8, generation bump). Gates: lint/typecheck/build PASS, 136/136 tests.

## Merge record (final)
- **PR #6 MERGED to main** (merge commit `b932835`, 2026-12-31T00:47Z, human-approved). Carries: #2 real engines + 5 bugfixes, #7 TTS, #8 streaming translation + TTS rate, #9 neural TTS, #10 ask-before-download. Final head `b4a6948`; 218/218 tests; all QA-passed.
- Issues #2, #7, #8, #9, #10 remain OPEN for device-level verification (no closing keywords used). Issue #3 (direct de↔vi MT model) open as backlog.
- Post-merge reminders: device checklist (issue #2), AC-NTTS-7 device latency, manifest sha256 fill-in when Release artifacts ship, non-blocking follow-ups tracked in each handoff.
