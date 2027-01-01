# GitHub Issue #49 — Native llama.cpp Capacitor plugin for the on-device LLM (mmap'd weights, no WebView memory ceiling) — make LLM the default MT engine
- **Type:** Requirement
- **Issue:** #49 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/49)
- **Branch:** `feat/issue-49-native-llama-plugin`
- **Current Stage:** QA
- **QA Retry Count:** 1 / 2 (device-QA rework round 1)

## BA Specification
- **Status:** READY — Open Questions OQ-1/OQ-2 below are non-blocking: safe defaults are chosen and specified in the ACs, user confirmation is requested before merge (not before dev starts).
- **Summary / Expected vs. Actual:**
  - **Actual (post-#44/#46):** the LLM MT path works but runs inside WKWebView: wllama (llama.cpp WASM) loads the full ~460 MB GGUF into the WebView process (even the file-backed OPFS Blob gets paged through the WebView heap), so the ~1–1.5 GB WKWebView memory ceiling caps model size and makes the LLM engine jetsam-prone alongside ASR/TTS packs. The LLM engine is also still opt-in (`VITE_LLM_MT=on`; default OFF pending the #44 quality gate).
  - **Expected:** a **native Capacitor plugin embedding llama.cpp (Swift, iOS-only)** — weights live as a native sandbox file and are **mmap'd by the OS**; inference runs **outside the WebView**; the JS heap ceiling disappears. The existing web streaming download + incremental SHA-256 (#46) stays; the verified bytes are **handed to the plugin exactly once** to persist as a native sandbox file; every load mmaps **from disk** (no full GGUF buffer over the bridge, no Cache Storage round-trip at session start). **LLM becomes the default MT engine** (flag default flips to ON when pack + native runtime are available). **wllama WASM stays as the fallback** (plain-browser Mini App / dev server), Bergamot remains the last resort. The fallback chain is truthful (engine indicator always shows the real engine) and never silent.
  - **Agreed scope (user-confirmed, do not reopen):** iOS only; native file persist via one-time handoff from the web download path; LLM default ON; wllama fallback preserved.
  - **Grounding (code as of `713cfa0`):** `src/mt/llm/runtime.ts` defines the injectable `LlmRuntime` contract (`kind`, `load(model: Uint8Array | Blob)`, `generate(LlmGenerateRequest)`, `dispose()`) — the native runtime plugs in behind this SAME interface, so `LlmMtEngine`'s prompt/strip/sanitize contract (AC-LLM-2/3), `FallbackMtEngine` (AC-LLM-7/8) and every engine test stay headless-testable. `src/engines/selection.ts` already routes `preferLlm` de<->vi sessions (note: `selectLlmEngine` probes the Apple `TranslationBridge` FIRST — see OQ-1); `src/engines/context.ts` builds the runtime chain LLM → Apple-native → Bergamot and exposes `LLM_ENGINE_LABELS`; `src/mt/llm/llmFlag.ts` gates everything with `LLM_MT_ENABLED_DEFAULT = import.meta.env.VITE_LLM_MT === 'on'`. `src/models/store.ts` (#46) streams + verifies downloads into the OPFS/IDB-backed `PackCache` (`loadFile` for packs ≥ 64 MB). `ios/App/App/TranslationBridgePlugin.swift` proves the Capacitor plugin pattern the new plugin follows.

### Acceptance Criteria

#### Native plugin & `LlmRuntime` contract (vitest/headless — injectable runtime)
- [ ] **AC-NLM-1 (native plugin + contract-compatible runtime):** Given a new Swift Capacitor plugin embedding llama.cpp (registered alongside `TranslationBridgePlugin`, e.g. jsName `LlamaCpp`), When the JS side wraps it as a `NativeLlmRuntime` implementing the EXISTING `LlmRuntime` interface (`kind: 'native'`, `load`, `generate`, `dispose`), Then `LlmMtEngine`, the prompt/strip/sanitize contract (AC-LLM-2/3) and `FallbackMtEngine` (AC-LLM-7/8) work UNCHANGED with it — the runtime is injectable via the existing `createLlmRuntime` seam, and tests drive the whole engine chain headless with a scripted fake native runtime (same pattern as today's wllama fakes).
- [ ] **AC-NLM-2 (mmap'd load from file path — no byte buffer over the bridge):** Given the native runtime, When the model is loaded, Then the JS layer passes ONLY a pack identifier/file-path reference to the plugin (NEVER the GGUF bytes), and the native side mmaps the sandbox file via llama.cpp's mmap-backed loader — testable in vitest by asserting the fake bridge's `load` call carries no byte payload; device truth (JS heap stays at web-app levels during load) is AC-NLM-15.
- [ ] **AC-NLM-3 (off-main-thread generation):** Given the native plugin, When a generation runs, Then inference executes off the WKWebView main thread (background queue / detached task) and the result arrives asynchronously over the bridge — the WebView main thread stays responsive (UI/ASR/TTS not blocked) during a generation. (Contract asserted in vitest with the fake; responsiveness verified on device in AC-NLM-16.)

#### One-time persist path (web download → native file → offline disk loads)
- [ ] **AC-NLM-4 (one-time atomic persist):** Given the #46 streaming download finished and verified the GGUF (incremental SHA-256, unchanged `ModelStore` pipeline), When the LLM pack is installed on a device with the native plugin, Then the verified bytes are handed to the plugin EXACTLY ONCE, the plugin writes them to its native sandbox (e.g. `Models/<packId>.gguf`) via an atomic write (temp file + rename) and confirms persistence — and the handoff is idempotent: a subsequent session re-persists ONLY if the native file is missing or its checksum mismatches.
- [ ] **AC-NLM-5 (persist integrity & failure recovery):** Given the persist handoff, When it is interrupted (app killed mid-write), fails, or the persisted file does not match the expected sha256, Then no half-written file is ever loadable (temp file cleaned up / rename-only publication), the next `load` reports the model as not-persisted, and the system either re-persists (bytes still available) or falls back to the wllama path — a corrupt native file is NEVER loaded as a translation engine.
- [ ] **AC-NLM-6 (offline cold start from disk):** Given the pack was persisted once, When a session starts fully offline (airplane mode, cold app start), Then the native runtime mmaps the file from the sandbox with ZERO GGUF bytes over the bridge, ZERO read of the web OPFS/IDB copy for the GGUF, and ZERO network calls — the session starts on the native LLM engine exactly like today's cached-pack start (AC-LLM-10 semantics), and a missing native file degrades per AC-NLM-5 (never a crash).

#### Cancellation & cache lifecycle
- [ ] **AC-NLM-7 (cancellation semantics preserved):** Given the native runtime, When a generation is abandoned (pipeline stale-drop after `switchPair`, engine `dispose()`, or a superseding generation), Then no result of the abandoned generation ever reaches the caption, no callback fires after `dispose()`, and the native session/worker is fully released (no leaked inference task) — the observable semantics match today's AC-8 stale-drop + dispose-hygiene contract; if the plugin additionally exposes an explicit abort that frees compute early, it is used, but it is not required for this AC.
- [ ] **AC-NLM-8 (native file lifecycle parity):** Given the native persisted GGUF, When the user clears models (`ModelStore.clearAll` / settings) or the web pack entry is evicted as corrupt, Then the native sandbox file for that pack id is deleted too (no orphaned ~460 MB file), and native disk usage is reflected wherever the app reports model storage.

#### Engine selection & fallback chain (vitest/headless)
- [ ] **AC-NLM-9 (selection order + truthful indicator):** Given a de<->vi pair with the LLM flag enabled, When the engine is selected, Then the chain is: **native llama.cpp plugin (probed) → wllama WebGPU (probe passes) → wllama WASM CPU (runtime assets reachable) → Bergamot**; each tier is chosen only when its dependency is available, and the engine indicator shows the REAL engine — new `LlmEngineKind` value (e.g. `'llm-native'`) with label `LLM · Native` added to `LLM_ENGINE_LABELS`.
- [ ] **AC-NLM-10 (Apple Translation bridge stays, demoted):** Given the existing `Apple · Native` system-bridge engine (#44 Option A, currently the runtime fallback tier #2 in `context.ts` and probed FIRST in `selectLlmEngine`), When the native LLM is available, Then the native LLM outranks it (LLM is the default per the agreed scope) and the system bridge remains a working fallback tier below it — no regression of the Option A path (exact rank per OQ-1: default = native LLM → Apple bridge → wllama → Bergamot).
- [ ] **AC-NLM-11 (wllama fallback unchanged):** Given a plain-browser Mini App / dev-server session (no Capacitor bridge — plugin probe fails), When a de<->vi pair loads, Then the behavior is byte-for-byte today's: wllama WebGPU primary, Wllama CPU fallback, same indicators (`LLM · WebGPU` / `LLM · CPU`), same lazy-chunk loading, zero native plugin involvement.
- [ ] **AC-NLM-12 (Bergamot fallback unchanged):** Given the native LLM (or wllama) fails to load or translate at runtime, Then the existing `FallbackMtEngine` semantics hold: `onFallback` fires exactly once, the visible banner names the reason, the indicator switches to `Bergamot`, the English-pivot two-leg behavior is preserved (AC-LLM-7/8), and the session still translates.

#### Feature flag default flip (vitest/headless)
- [ ] **AC-NLM-13 (default ON with opt-out):** Given the quality gate from #44 has passed, When no user override exists, Then `LLM_MT_ENABLED_DEFAULT` flips to ON — the LLM engine is the DEFAULT for de<->vi whenever pack + native runtime (or wllama fallback) are available; opt-out still works: localStorage `llm-mt.v1 = 'off'` (or build-time `VITE_LLM_MT=off`) restores the Bergamot-only behavior for de<->vi; `tests/llm-flag.test.ts` is updated to the new default and keeps the override-wins / junk-value / pair-scoping cases green.

#### Non-regression (vitest/headless)
- [ ] **AC-NLM-14 (suite + pipeline invariance):** Given the whole change, When CI runs, Then ALL existing suites stay green (currently 41 files / 460 tests), `src/asr/pipeline.ts` remains byte-identical, the #46 streaming download + incremental checksum code is untouched, en pairs stay on Bergamot, and the prompt-construction/sanitization/strip tests (AC-LLM-2/3) pass unchanged with the native runtime fake.

#### Device verification (manual — iPhone 14 Pro Max, iOS 26; pattern of #44's AC-LLM-11..14)
- [ ] **AC-NLM-15 (memory ceiling lifted):** Given the app on device with the native plugin, When the LLM engine loads and translates, Then WKWebView's JS heap peak stays at web-app levels (no GGUF-sized allocation in the WebView process), no jetsam/OOM kill occurs, and native memory is bounded by the mmap'd weights + KV cache; Dev records the measured numbers (WebView heap peak, native footprint) in this handoff.
- [ ] **AC-NLM-16 (load latency & responsiveness):** Given the mmap'd model, When a session starts and sentences are translated, Then Dev records: model load time (cold/warm, target ≈ current wllama numbers or better) and per-sentence latency (target: within the #44 envelope, p50 ≤ 2 s, p95 ≤ 3.5 s), and the UI thread stays responsive during generation (no input/animation stalls). Missed targets are re-baselined in the handoff, not silently dropped.
- [ ] **AC-NLM-17 (offline cold start on device):** Given a device where the pack was persisted once, When the app is killed and relaunched in airplane mode, Then the session starts on `LLM · Native` from the sandbox file with zero network and no re-persist transfer (persist happens once, verified by bridge logs/diag).
- [ ] **AC-NLM-18 (long-session stability):** Given a 10-minute live de<->vi session (ASR + native LLM MT + TTS), Then no OOM kill occurs, no memory growth trend appears across sentences (native and WebView), the engine indicator stays accurate, and mid-session pair switches (`de->vi` ⇄ `en->de`) dispose/rebuild the native runtime without leaks (AC-NLM-7 hygiene).

- **Edge Cases & Non-Regression Scope:**
  - **Non-regression (hard gates):** all existing vitest suites green; `src/asr/pipeline.ts` byte-identical (throttle, material gate, 30 s timeout guard, latency recorder, `onTranslated`, stale-drop all apply to native-LLM translations unchanged); #46 streaming download/incremental-checksum code untouched (the persist step is an ADD-ON after verification, not a replacement); wllama WebGPU/CPU paths and their indicators unchanged; Bergamot fallback + en-pair behavior unchanged; Apple Translation bridge (#44 Option A) still functional as a fallback tier; prompt/strip/sanitize contract (AC-LLM-2/3) identical for the native runtime (it reuses `LlmMtEngine` wholesale).
  - **Edge cases to test/verify:** plugin absent (plain browser/dev server) → wllama path, native probe memoized-false, never retried per session; native file deleted/corrupted out-of-band (user clears app data partially) → sha256 check fails → re-persist or wllama fallback, never a crash; persist handoff interrupted mid-write → temp file cleaned, idempotent re-persist on next opportunity; concurrent loadPair calls during persist → single-flight (existing `LlmMtEngine.loadPromise` pattern + native-side serialization); pack re-downloaded after a model update (new sha256) → native file re-persisted under the new checksum, stale file replaced; low storage during persist → clear error surfaced via the existing AppError/banner taxonomy, session falls back to wllama; generation requested while the previous one is still running → queued or superseded per AC-NLM-7, never interleaved garbage output; native plugin returns malformed output → same sanitizer (`sanitizeLlmOutput`) applies.
  - **Explicitly out of scope:** Android (native llama.cpp plugin for Android is a follow-up), cloud/online translation (user-rejected), speech-to-speech, ASR/TTS changes, fine-tuning/LoRA, changing the GGUF pack itself (same `llm-qwen3-0.6b-q4` artifact), removing the wllama WASM runtime.
- **Open Questions:** RESOLVED by the human (coordinator, post-BA):
  1. **OQ-1 → RESOLVED: demote the Apple bridge.** Final de<->vi chain: native llama.cpp → Apple Translation bridge → wllama WASM → Bergamot (as specified in AC-NLM-10's proposed default).
  2. **OQ-2 → RESOLVED: delete the web GGUF bytes after verified native persist**, keep only the meta entry (sha256 for integrity checks); re-download if the native file is later lost (as specified in AC-NLM-4/8).
  3. **OQ-3:** unchanged — dev's choice, no answer needed.
  3. **OQ-3 (non-blocking, dev's choice):** transport for the one-time persist handoff (chunked base64 bridge calls vs. a single call) — the AC only constrains "handed once, atomic, verifiable, no re-transfer". Also the plugin's minimum deployment target (assumed = existing app target).

## Dev Implementation
- **Root Cause / Design Approach:**
  - **Runtime (AC-NLM-1..3):** `createNativeLlamaRuntime` (src/mt/llm/nativeLlama.ts) implements the EXISTING `LlmRuntime` interface behind the same injectable factory seam (`kind: 'native'`, new `LlmModelHandle { packId, sha256 }` path-reference load type) — `LlmMtEngine`/`FallbackMtEngine`/prompt-strip-sanitize unchanged. Loads carry ONLY a pack id + sha256 reference; the Swift plugin verifies then MMAPs the sandbox file (`Application Support/Models/<packId>.gguf`) and generates on a serial background queue. Dispose/supersede generation hygiene per AC-NLM-7 (abort + seq guard + disposed guard).
  - **One-time persist (AC-NLM-4/5, OQ-2/OQ-3):** `NativeModelPersistor` (src/models/nativePersist.ts) hands the verified bytes to the plugin EXACTLY ONCE via chunked base64 (1 MiB chunks — OQ-3 choice); plugin writes `<packId>.gguf.tmp` and publishes by rename only after a native full-file SHA-256 match (CryptoKit, streaming); sidecar digest enables cheap status checks. Idempotent (status check first), single-flight per pack id, interrupted writes leave only a temp file. Hook: `afterPackInstall` add-on after the UNCHANGED #46 verified install (planner/modelGate → App), then `persistLlmPackToNative` deletes the web GGUF bytes and keeps the meta (`ModelStore.deletePackBytes`, OQ-2).
  - **Selection/chain (AC-NLM-9..12, OQ-1):** `selectLlmEngine` now probes the native llama.cpp plugin FIRST: native LLM → Apple bridge (demoted, intact) → wllama WebGPU → wllama CPU → Bergamot; new `LlmEngineKind` `'llm-native'`, indicator `LLM · Native` in `LLM_ENGINE_LABELS`. Context builds a visible 5-tier native chain when `mtEngineKind === 'llm-native'`; 'llm-webgpu'/'llm-cpu' routing is byte-for-byte unchanged; plain-browser probe is memoized-false per session.
  - **Flag (AC-NLM-13):** `LLM_MT_ENABLED_DEFAULT` = `VITE_LLM_MT !== 'off'` (ON); opt-out via storage `llm-mt.v1='off'`.
  - **llama.cpp embedding (OQ-3, disclosed):** C-level call isolated in `ios/App/App/LlamaCppCore.swift` behind `canImport(llama)` — the real llama.cpp C-API implementation (mmap params, chat template, sampler chain, cancellation) compiles in once the SwiftPM product `llama` is vendored into the App target. This environment has NO full Xcode (CLT only), so a clearly-marked `LlamaCppCoreStub` (real mmap(2) of the sandbox file, deterministic echo generation, `isSupported()` reports `core: "llama.cpp-stub"`) keeps the project buildable. Everything else in the plugin surface is fully implemented. Swift files parse-checked (`swiftc -parse` OK); `project.pbxproj` updated (plutil OK). **AC-NLM-15..18 need the vendored real core — device checklist is in the PR body.**
- **Files Changed:**
  - New: `src/mt/llm/nativeLlama.ts`, `src/models/nativePersist.ts`, `ios/App/App/LlamaCppPlugin.swift`, `ios/App/App/LlamaCppCore.swift`, `tests/native-llm.test.ts`.
  - Modified: `src/mt/llm/runtime.ts` (kind 'native' + LlmModelHandle), `src/mt/llm/llmEngine.ts` (additive `loadPackHandle` dep, reference-first load), `src/mt/llm/llmFlag.ts` (default ON), `src/engines/selection.ts` (probeLlamaNative tier + 'llm-native'), `src/engines/context.ts` (label + native chain + corrupt-eviction native parity), `src/models/store.ts` (additive `deletePackBytes`), `src/models/planner.ts` (native-aware readiness + afterPackInstall hook), `src/app/modelGate.ts` (afterPackInstall pass-through + native-aware planning), `src/app/App.tsx` (persist add-on wiring + clearAll native parity), `tests/llm-flag.test.ts`, `ios/App/App.xcodeproj/project.pbxproj`.
  - Untouched (verified): `src/asr/pipeline.ts` (byte-identical), the #46 streaming download/incremental-checksum code.
- **Tests Added & Executed:**
  - `tests/native-llm.test.ts`: 35 headless tests over a scripted `FakeLlamaBridge` driving the REAL runtime/persistor/selection/context code — AC-NLM-1 (contract compat + sanitizer), AC-NLM-2 (no byte payload on load), AC-NLM-3/7 (async generation, dispose/supersede hygiene), AC-NLM-4/5 (chunked atomic persist, idempotency, mid-write interruption, checksum mismatch, single-flight, pack-update re-persist), AC-NLM-6 (offline cold start: zero bytes/reads/network), AC-NLM-8 (clearAll + corrupt-eviction native parity, storage indicator parity), AC-NLM-9/10/11 (selection order, truthful indicator, zero plugin involvement on plain web), AC-NLM-12 (visible cascade Apple→WebGPU→CPU→Bergamot, pivot preserved).
  - `tests/llm-flag.test.ts` updated to the ON default (AC-NLM-13).
  - Gates: `npm test` 42 files / **495 tests GREEN** (was 41/460); `npm run lint` ✅; `npm run typecheck` ✅; `npm run build` ✅.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/50 (Draft; body contains "Closes #49" + device-QA checklist for AC-NLM-15..18). Head: `c2b7d2a` (before the handoff commit).


### Dev Rework Round 1 (device-QA findings, user-approved product decision)
- **Device findings (iPhone 14 Pro Max, iOS 26, screenshots):** (1) Apple bridge translations with context crashed the strip step — "context-aware MT output could not be stripped: expected 3 sentence(s), got 5" (Apple's Translation framework returns MULTI-LINE output). (2) The native llama.cpp tier NEVER engaged because the LLM pack was never downloaded: `packIdsForPair` still carries the #44 "zero packs" shortcut, so `selectNativeLlamaEngine` returned null forever and the chain fell through to Bergamot. (3) Product decision by the user: keep the zero-download instant start AND add a non-blocking dismissible offer of the one-time LLM download while a de<->vi session runs.
- **Fix 1 — Apple bridge line contract (bug):** `NativeMtEngine.translate` collapses ALL whitespace runs in the bridge result to one line + trim (`toSentenceLine`, same line-contract as `sanitizeLlmOutput`) BEFORE echoing context + translation; context echo lines untouched. Test seam `setNativeBridgeForTests` added (exact `setLlamaCppBridgeForTests` pattern). New `tests/native-bridge-engine.test.ts` (9 tests: multiline collapse, stripContextTranslation round-trip, single-line unchanged, empty, no-bridge/unsupported throws, probe via seam).
- **Fix 2 — non-blocking LLM pack offer (product, user-approved):** new `src/app/nativeLlmOffer.ts`:
  - `shouldOfferNativeLlm` (pure): offers only when de<->vi AND flag on AND `nativeLlamaSupported()` AND pack NOT available (neither natively persisted nor web-cached — `nativeLlmPackAvailable`) AND online.
  - `NativeLlmOfferGuard`: session-scoped memo — dismissal suppresses for the session (re-offer next session); a FAILED install resets the shown memo so it may re-fire.
  - `installNativeLlmPack` (accept part 1): the EXISTING #46 streaming download pipeline (ModelStore + Downloader, progress UI via the existing `download` state), then `persistLlmPackToNative` (OQ-2: web bytes deleted after verified persist, meta kept); failures mapped via `gateErrorMessage` (AC-15 taxonomy).
  - `adoptNativeLlmEngine` (accept part 2): re-selects engines; requires `llm-native`; rebuilds the engine context via the SHARED `rebuildEngineContext` closure (extracted from switchPair's rebuildContext — same onMtEngineChange wiring) and applies a SAME-PAIR `pipeline.switchPair` — generation bump + stale drop, so in-flight segments of the old engine never double-fire `onTranslated` (no restart, AC-8 semantics; proven over a REAL AsrPipeline in tests).
  - App wiring: `maybeOfferNativeLlm` fires when a session starts (after capture) and after a successful pair switch into de<->vi; banner `NativeLlmOffer` (components.tsx) mirrors NeuralVoiceOffer with Download / Not-now; dismissal = session-scoped; the blocking consent modal and `packIdsForPair` consent behavior are UNTOUCHED (#44 instant start intact).
  - Tests: `tests/native-llm-offer.test.ts` (16 tests: decision matrix, guard semantics, accept part 1 incl. real OQ-2 persist + failure paths, adopt wiring incl. selection-not-native + error taxonomy, real-pipeline stale-drop/no-double-fire).
  - `FakeLlamaBridge` extracted to `tests/fakeLlamaBridge.ts` (shared by native-llm + native-llm-offer suites).
- **Note:** two TEMP device-QA debug edits in App.tsx (forced diag overlay + extended selftest probe) are the coordinator's local changes and are deliberately NOT committed.
- **Rework gates:** `npm test` 44 files / 520 tests GREEN; lint ✅; typecheck ✅; build ✅.

## QA Verification

**QA stage:** Verified independently against the real diff (`7d96e42` merge-base → head `24a92b3`, PR #50) — every AC re-derived from the actual code/diff and tests, all gates re-run fresh in this session. Prose not trusted.

### Verdict: PASS (headless scope, AC-NLM-1..14)

Mandatory follow-up before the PR leaves Draft: AC-NLM-15..18 device QA per the PR checklist (correctly not claimed anywhere).

### AC Verification Matrix

| AC | Verdict | Evidence (re-derived from code/diff, not prose) |
|----|---------|--------------------------------------------------|
| AC-NLM-1 | PASS | `src/mt/llm/runtime.ts`: `LlmRuntime.kind` extended with `'native'`, new `LlmModelHandle {packId, sha256}`, `load(model: Uint8Array \| Blob \| LlmModelHandle)` — same interface seam. `createNativeLlamaRuntime` (src/mt/llm/nativeLlama.ts) is contract-compatible; `LlmMtEngine`/`FallbackMtEngine`/prompt-strip-sanitize diffs are additive only (optional `loadPackHandle` dep). `tests/native-llm.test.ts` (35 tests, count verified) drives the REAL engine chain headless via a scripted `FakeLlamaBridge`, incl. end-to-end translate through `LlmMtEngine` + `FallbackMtEngine` with a native primary. |
| AC-NLM-2 | PASS | JS side: handle path issues only `nativeModelStatus({packId, sha256})` + `loadModel({packId, sha256, nCtx})` — test asserts zero byte payloads and zero persist calls on the load path; `LlmMtEngine` tries the handle first (reference-first load). Swift side: `loadModel` receives only packId/sha256/nCtx, verifies full-file SHA-256, then mmaps (`use_mmap = true` in `LlamaCppCoreImpl`; real `mmap(2)` in the stub). No GGUF-byte parameter exists on any load surface, JS or Swift. |
| AC-NLM-3 | PASS (headless contract) | Plugin `generate` runs on a serial background `inferenceQueue` + `Task.detached` (never main); JS awaits the bridge promise. Headless contract asserted (async resolution, bounded params passthrough). Device responsiveness belongs to AC-NLM-16. |
| AC-NLM-4 | PASS | `NativeModelPersistor.doPersist`: status check first (idempotent — skips when persisted+matching; test asserts ZERO re-transfer), then persistBegin → persistChunk×N (1 MiB `NATIVE_PERSIST_CHUNK_BYTES = 1 << 20`, OQ-3) → persistCommit. Swift: writes `<packId>.gguf.tmp`, publishes via rename (`moveItem`) only after full-file SHA-256 (CryptoKit, streaming 1 MiB reads) matches; sidecar `<packId>.gguf.sha256` written. `afterPackInstall` runs strictly after the unchanged `store.install` (#46) — add-on only. Single-flight per pack via module-level chain map; concurrent-persist test passes. |
| AC-NLM-5 | PASS | Interrupted write: only the `.tmp` exists (final path appears only via rename; `nativeModelStatus` reports not-persisted); `persistBegin` truncates leftover tmp. Commit mismatch → tmp deleted + reject → typed `ChecksumMismatch` in JS. `loadModel` re-verifies full SHA-256 BEFORE mmap (corrupt file never loaded; test: status mismatch → reject, zero loadModel calls). Byte-path recovery re-persists when the web copy still exists. |
| AC-NLM-6 | PASS | Offline cold-start test: after the one-time persist + web-byte deletion, `packsReadyOrOffline` (native-aware planner) reports ready, selection returns `llm-native`, engine loads by reference with zero new persist chunks, zero byte payloads, zero fetches, exactly one `loadModel`. Missing native file degrades per AC-NLM-5 (typed error → fallback chain), no crash path found. |
| AC-NLM-7 | PASS | Runtime: `generationSeq` guard drops results of superseded/disposed generations; generate after dispose throws (no callbacks); `dispose()` calls abort → dispose, never throws. Plugin: `Task.cancel` with `isCancelled` polled between tokens (early compute free), superseding generate cancels the in-flight task (old call rejected `GENERATION_CANCELLED`). Pipeline stale-drop untouched (pipeline.ts byte-identical). Tests: dispose-during-generation surfaces no text; hot pair-switch disposes/rebuilds. |
| AC-NLM-8 | PASS | `clearAllWithNative` (wired into App `clearModels`) deletes every native sandbox file after `store.clearAll()`; plugin `deleteModel` removes `.gguf`/`.sha256`/`.tmp`. Corrupt-eviction parity: `loadPackBytes/loadPackFileWithNativeEviction` in context.ts call `deleteNativeModel` on web-entry errors (test: corrupt web pack evicts native file + visible fallback). Storage indicator parity via the kept meta (OQ-2). |
| AC-NLM-9 | PASS | `selectLlmEngine` probes the native plugin first (probe memoized-false per session, never retried — tested), then `nativeLlmPackAvailable`. `'llm-native'` added to `LlmEngineKind`; `LLM_ENGINE_LABELS['llm-native'] = 'LLM · Native'`. Each tier gated on its dependency (probe and model-availability tests). Native chain built only for `mtEngineKind === 'llm-native'`. |
| AC-NLM-10 | PASS (OQ-1) | Chain implemented exactly per OQ-1: native LLM → Apple bridge (`NativeMtEngine` intact, demoted) → wllama WebGPU → wllama CPU → Bergamot, each switch visible via onFallback + indicator. Tests: native outranks Apple; native unavailable → Apple tier selected. |
| AC-NLM-11 | PASS | Plain-browser path unchanged: native probe fails (memoized false), `createLlmFirstEngine` untouched for 'llm-webgpu'/'llm-cpu'; `loadPackHandle` is injected only on the native chain's LlmMtEngine. No diffs under src/mt beyond the declared files (wllama runtime, prompt, real.ts untouched). Test: plain-browser chain identical with zero plugin involvement. |
| AC-NLM-12 | PASS | `FallbackMtEngine` semantics unchanged; native chain cascades visibly native → Apple → WebGPU → CPU → Bergamot with onFallback + indicator updates; English-pivot behavior preserved (test: full cascade, session still translates via Bergamot). |
| AC-NLM-13 | PASS | `LLM_MT_ENABLED_DEFAULT = import.meta.env.VITE_LLM_MT !== 'off'` (ON). Opt-out: storage `llm-mt.v1='off'` (override wins) or `VITE_LLM_MT=off`. `tests/llm-flag.test.ts` updated: default ON (incl. null storage), override wins, junk → default-ON, pair scoping intact (en pairs never LLM), throwing storage degrades to default without throwing. |
| AC-NLM-14 | PASS | Gates re-run fresh (below) all green; `src/asr/pipeline.ts` byte-identical vs merge-base; #46 streaming/checksum code (`downloader.ts`, `checksum.ts`, `installer.ts`, `sha256.ts`) byte-identical; en pairs remain Bergamot (unchanged routing); prompt/sanitize tests unchanged and green — native output flows through the same `sanitizeLlmOutput` in `LlmMtEngine.translate` (llmEngine.ts), so AC-LLM-2/3 contract holds for the native runtime. |
| AC-NLM-15..18 | NOT VERIFIED (device-only; correctly not claimed) | No headless or in-repo claim of these passing: PR body checklist boxes are unchecked with an explicit "NOT faked" statement; the Dev section says they need the vendored core; the test-suite header states they are device-only. Stub honesty verified: `LlamaCppCoreStub.coreName = "llama.cpp-stub"` surfaced via `isSupported()`, stub generation is a clearly-labeled deterministic echo, the stub's `mmap(2)` of the sandbox file is real, real C-API code compiles under `canImport(llama)`. |

### PR metadata check
- Title starts with `[#49]`: YES ("[#49] Native llama.cpp Capacitor plugin (mmap'd weights) — LLM becomes the default MT engine").
- Body contains `Closes #49`: YES. Device-QA checklist for AC-NLM-15..18 present with unchecked boxes and blank measurement fields: YES.
- Draft: YES. Head OID = `24a92b3…` = the verified commit.

### Regression Suite Status (fresh run in this QA session)

| Gate | Result |
|------|--------|
| `npm test` | PASS — 42 test files, 495 tests passed, 0 failed (was 41/460; +35 in tests/native-llm.test.ts, llm-flag updated in place) |
| `npm run lint` (eslint) | PASS — exit 0, no findings |
| `npm run typecheck` (tsc --noEmit) | PASS — exit 0 |
| `npm run build` (vite) | PASS — built successfully (~12 s) |
| `swiftc -parse` (both new Swift files) | PASS — clean |
| `plutil -lint project.pbxproj` | PASS — OK |

Hard gates re-verified by byte comparison against merge-base `7d96e42`: `src/asr/pipeline.ts` IDENTICAL; `src/models/downloader.ts`, `src/models/checksum.ts`, `src/models/installer.ts`, `src/models/sha256.ts` IDENTICAL; no diffs under `src/mt` beyond the declared files (wllama runtime, Bergamot path, `real.ts`, prompt untouched).

### Discrepancies / observations (non-blocking)

1. Observation (AC-NLM-6 / first-session selection cost): `nativeLlmPackAvailable` calls `store.load(LLM_MT_PACK_ID)` — a full ~460 MB read into the JS heap — on every selection while the pack is not yet natively persisted. This matches the pre-existing readiness-read pattern and no AC is violated, but on the first session after download it means a full web-cache read during selection in addition to the persist handoff. A cheap meta/sidecar-only readiness check could be a follow-up.
2. Cosmetic comment drift: the `LlamaCppCore.swift` stub header says `isSupported` reports `core: "stub"` while the actual value is `llama.cpp-stub` (code and JS-side docs are consistent; wording only).
3. Swift plugin code is parse-checked only (no full Xcode in this environment); a full `xcodebuild` compile of the App target (including the Capacitor bridging of the new plugin) has not been executed anywhere in the pipeline — fold into device QA.

### Failure Details (if FAIL)

Not applicable — verdict PASS (headless scope). Blocking precondition for merge: device QA AC-NLM-15..18 after vendoring the llama.cpp SwiftPM product (so `isSupported()` reports `llama.cpp`, not `llama.cpp-stub`).

---

## QA Verification — Rework Round 1 (device-QA fixes 1+2)

**Scope verified:** commits `202d765` (Apple-bridge strip fix), `2452989` (non-blocking LLM offer + hot-switch adopt), `4b81226` (handoff). Diff base: previous QA head `fd2363c` → `4b81226`. Everything re-derived from the actual diff; prose not trusted.

### Verdict (Rework Round 1): **FAIL** — 1 new defect (D1, stale-pair adoption race, new code). Both rework fixes themselves verified correct; no regressions found; AC-NLM-1..14 still hold.

### AC-NLM-19 (proposed ID — Apple bridge strip fix, `202d652`/`202d765`): **PASS**

- `NativeMtEngine.translate` now applies `toSentenceLine` (`/\s+/g → ' '` + trim, from `src/mt/context.ts` — the same line-contract `buildContext` uses) to `res.text` BEFORE the `[...context, translated].join('\n')` echo; context echo lines untouched (they are input lines, already single-lined by `buildContext`).
- Verified against the real contract: round-trip through `stripContextTranslation` (2 context + 1 = exactly 3 lines) covered in the new `tests/native-bridge-engine.test.ts` (9 tests, count verified) — multiline collapse, whitespace-run collapse (tabs/blank lines), single-line byte-identical behavior, empty output, only-final-sentence-to-bridge, no-bridge/unsupported throws, probe via the new `setNativeBridgeForTests` seam (same injection pattern as `setLlamaCppBridgeForTests`). The reported device failure mode ("expected 3 sentence(s), got 5") is exactly what the round-trip test now prevents.
- Bergamot and LLM paths untouched by this change (diff scope: only `nativeEngine.ts` + tests).

### AC-NLM-20 (proposed ID — non-blocking LLM pack offer + adopt): **FAIL (D1)** — core flows PASS, one edge defect

Verified PASS sub-parts:
- `shouldOfferNativeLlm` (pure) decision matrix correct: de↔vi only, flag on, plugin probed, pack NOT available (native OR web), online → offer; every negative branch tested (6 tests).
- `NativeLlmOfferGuard` session scoping correct (dismissal wins over failed-install retry; re-offer next session).
- Accept part 1 (`installNativeLlmPack`): uses the EXISTING #46 streaming install (`store.install`), then `persistLlmPackToNative` (OQ-2: web bytes deleted after verified persist, meta kept); failures mapped through `gateErrorMessage` (AC taxonomy); persist-failure keeps the web copy (wllama path) and still reports ok.
- Accept part 2 (`adoptNativeLlmEngine`) core semantics: requires `llm-native` selection, rebuilds via the SHARED `rebuildEngineContext` (extracted from switchPair's closure — the refactor is behavior-preserving for `hotSwitchPair`: `next` becomes the `fallbackPair` parameter, same wiring), same-pair `pipeline.switchPair` generation bump; the real-pipeline test proves the in-flight OLD-engine translation never fires `onTranslated` and the new engine handles the next segment (no double-fire, AC-8 stale drop preserved).
- CRITICAL scope guard verified: `packIdsForPair` consent behavior UNCHANGED (not in the diff; de↔vi still requires only the ASR pack; instant start intact; offer is purely additive, non-blocking banner — not the consent modal). `src/asr/pipeline.ts` and all #46 files (`downloader/checksum/installer/sha256.ts`) byte-identical vs both origin-main merge-base and the previous QA head. `src/mt/context.ts`, `src/mt/llm/*`, `src/engines/*`, `src/models/*` (store.ts `deletePackBytes` excepted, previously reviewed) untouched in this round.
- Banner `NativeLlmOffer` mirrors NeuralVoiceOffer (info banner + Download/Not-now, `role=status`); hidden while a download is in progress.
- Fires only while a session runs (`pipelineRef` set), after start and after successful pair-switch into de↔vi; suppressed while a download is active.

### DEFECT D1 (FAIL): stale-pair adoption race — accepting the offer and switching pair during the download reverts the pipeline to the OLD pair

- **Repro:**
  1. Device/browser with the native plugin; start a de→vi session (offer condition met: LLM pack not available, online).
  2. Accept the offer → 484 MB streaming download starts (takes minutes on device; progress UI shown, banner hidden).
  3. While the download is in progress, switch the language pair (e.g. de→vi ⇒ en→de). The `LanguageSelector` is enabled during a download (`enabled={!switchingPair && !pendingConsent}` — `download` is not part of the guard) and `switchPair` is not blocked by `downloadRef`; the switch completes normally.
  4. Download finishes → `installNativeLlm`'s continuation runs `adoptNativeLlmEngine({ pair })` with `pair` captured from the render at accept time (stale `de->vi`).
- **Expected:** the adopt step must be a no-op (or surface an actionable message) when the session pair changed during the download; the en→de session must stay on Bergamot.
- **Actual:** `selectMode('de->vi')` returns `llm-native` (pack is now available), the engine context is rebuilt to `llm-native`, and `applyEngineRebuild('de->vi')` calls `speaker.reset('vi')` and `pipeline.switchPair('de->vi')` — the pipeline (ASR source language, MT direction, TTS target) silently reverts to de→vi while the UI selector shows en→de, with no error. Live captions are then translated in the wrong direction. No corruption of stored data, and en pairs are still routed to Bergamot by `getMt`'s `isLlmPair` check only for subsequent `getMt` calls — the pipeline/pair mismatch persists until the next manual switch.
- **Root cause:** `installNativeLlm` closes over `pair` (render-time value) and `applyEngineRebuild`/`adoptNativeLlmEngine` have no "session pair unchanged" guard; `adoptNativeLlmEngine`'s `deps.pair` is used unconditionally.
- **Suggested fix (dev's choice, any one suffices):** capture a `pairRef` and bail out of `installNativeLlm`'s continuation if `pairRef.current !== acceptedPair` (with a no-op or a silent skip); or pass the accepted pair through and have `adoptNativeLlmEngine` compare; or disable the pair selector while `download` is set (matches the consent-modal UX).
- Headless test to add with the fix: accept → pair switch mid-download → adopt is a no-op (pipeline direction unchanged).

### Regression Suite Status (fresh runs this session)

| Gate | Result |
|------|--------|
| `npm test` | PASS — 44 files / 520 tests green (495 + 9 native-bridge + 16 offer; matches expectation exactly; native-llm suite still 35 tests after the FakeLlamaBridge extraction to `tests/fakeLlamaBridge.ts`) |
| `npm run lint` | PASS (exit 0) |
| `npm run typecheck` | PASS (exit 0) |
| `npm run build` | PASS (~12 s) |

### Hygiene checks

- TEMP debug edits (forced `diagMode = true` + extended LLM selftest probe in App.tsx) verified UNCOMMITTED in the working tree (`git status`/`git diff src/app/App.tsx`) — intentionally not part of the branch; note lint/typecheck/test gates in this session ran with those TEMP edits present in the working tree (both are inert in tests/build; lint still exits 0).
- Committed App.tsx diff (fd2363c..4b81226) reviewed line-by-line: only offer-flow wiring, the shared `rebuildEngineContext` extraction (behavior-preserving), imports, and the banner render — no unrelated changes.
- PR #50 metadata: title still `[#49] …`; AC-NLM-15..18 checklist boxes remain UNCHECKED (not faked) after the rework. NOTE: the PR has been marked Ready-for-review (isDraft: false) — device QA for AC-NLM-15..18 is still outstanding; recommend returning it to Draft or merging only after the checklist is completed.

### Round-1 verdict rationale

Both device-QA fixes are correctly implemented and fully regression-clean, but the new offer/adopt flow introduces one reachable functional defect (D1) with user-visible wrong-direction translation. One focused fix + test expected; QA retry budget: this consumes the round-1 QA pass (retry count 1/2 recorded by dev).

---

## Dev Rework Round 2 (D1 fix) — QA rework 2/2

- **D1 resolution (stale-pair adoption race):** guarded BOTH ends, belt and suspenders:
  1. `adoptNativeLlmEngine` (src/app/nativeLlmOffer.ts) gained an optional `currentPair?: () => LangPair` dep — when the live session pair differs from the accepted pair, the adopt is a SILENT no-op (no context rebuild, no `pipeline.switchPair`, no error banner): the session legitimately moved on and the pack stays installed + persisted for the next selection.
  2. `installNativeLlm` (App.tsx) bails out early via a new `pairRef` when the pair changed during the download, AND passes `currentPair: () => pairRef.current` so the check is re-evaluated inside adopt (the pair could also change during selection/rebuild itself).
  3. `LanguageSelector` is now disabled while a download is active (`enabled={!switchingPair && !pendingConsent && !download}`) — the same UX as the consent modal; this closes the whole class of download/switch races (including the consent path).
- **Regression tests added** (tests/native-llm-offer.test.ts, 16 -> 19): stale-pair adopt is a silent no-op (rebuild/apply/reportError all asserted never called); pair-unchanged happy path still adopts; END-TO-END over a REAL AsrPipeline: session switched de->vi => en->de mid-download, stale adopt no-op, in-flight en->de translation completes exactly once with the correct direction (never disturbed, never double-fired).
- **Gates (fresh):** `npm test` 44 files / 523 tests GREEN; lint ✅; typecheck ✅; build ✅. TEMP device-QA debug edits in App.tsx remain uncommitted (coordinator's local changes).

---

## QA Verification — Rework Round 2 (D1 fix) — FINAL RETRY

**Scope verified:** `d96f0b0` (D1 fix + tests) + `1eabbd8` (handoff), diffed against `0861346` (my round-1 QA head; equivalently the `4b81226` state plus my handoff-only commit). Everything re-derived from the actual diff; prose not trusted.

### Verdict (Rework Round 2): **PASS**

D1 is genuinely closed (three independent layers, verified in the diff), all prior ACs still hold, all gates fresh-green, no scope creep. Remaining precondition before merge: device QA for AC-NLM-15..18 (see metadata note below).

### D1 closure evidence (from the diff, not prose)

1. **`adoptNativeLlmEngine` (src/app/nativeLlmOffer.ts):** new optional `currentPair?: () => LangPair` dep; when `currentPair() !== pair` the adopt returns `false` BEFORE `selectMode`, `rebuildContext`, `applyEngineRebuild` and WITHOUT calling `reportError` — a silent no-op exactly as specified. The pack stays installed/persisted; the next selection or pair-into-de↔vi picks it up naturally (selection order unchanged).
2. **`installNativeLlm` (App.tsx):** (a) new `pairRef` (live, updated every render) — early bail `if (pairRef.current !== pair) return` after the download/persist completes (covers the belt window before adopt is even called); (b) passes `currentPair: () => pairRef.current` so the guard is re-evaluated inside adopt — this also covers a pair change during the async `selectMode`/rebuild window inside adopt.
3. **`LanguageSelector` disabled while a download is active:** `enabled={!switchingPair && !pendingConsent && !download}` — closes the race class at the UI level too. Re-enable safety verified across all three download sites: `setDownload(null)` runs on success AND failure in `installNativeLlm` (line after the awaited `installNativeLlmPack`, which never throws — it catches internally and returns `{ok:false}`), in `installNeuralVoice` (try + catch both clear), and in `ensureModels` (`ensureModelsForPair` is a total function — catch-all returns a result, never throws — so `setDownload(null)` always runs). Selector re-enables on download end/fail in every path; no legitimate flow is blocked (consent modal and switching locks behave exactly as before, plus `download` now joins the existing lock set).

### Regression tests (16 → 19, verified)

1. **D1 unit:** stale pair (`currentPair` differs) → `ok=false` with rebuild/apply/reportError asserted NEVER called (silent).
2. **D1 happy path:** pair unchanged → adopt proceeds (`applied=['de->vi']`) — guard never blocks the legitimate flow.
3. **D1 end-to-end over a REAL AsrPipeline:** session switched de→vi ⇒ en→de mid-download; stale adopt is a no-op (rebuild/apply would throw if invoked); the in-flight en→de translation completes exactly once with the correct direction (`en>de:…`) — no revert, no double-fire, no disturbance of the live pair.

### Scope / non-regression re-check

- Diff `4b81226..d96f0b0` touches exactly 3 files: `src/app/App.tsx`, `src/app/nativeLlmOffer.ts`, `tests/native-llm-offer.test.ts` (+ handoff). Zero changes under `src/mt`, `src/engines`, `src/models`, `src/asr`, `ios/` — no scope creep.
- All previously verified ACs still hold by inspection of this diff: AC-NLM-1..14 untouched (runtime/persist/selection/context/flag code not modified in this round), AC-NLM-19 strip fix untouched (`nativeEngine.ts` not in the diff).
- TEMP debug edits (forced `diagMode`, extended selftest probe in App.tsx) still present ONLY as uncommitted working-tree changes (`git status` / `git diff src/app/App.tsx`), exactly as in round 1 — the committed App.tsx diff contains only the D1 fix + comment.
- AC-NLM-15..18 remain unclaimed: PR body checklist boxes still unchecked.

### Regression Suite Status (fresh runs, this session)

| Gate | Result |
|------|--------|
| `npm test` | PASS — 44 files / 523 tests green (520 + 3 new D1 tests; matches expectation exactly) |
| `npm run lint` | PASS (exit 0) |
| `npm typecheck` (`tsc --noEmit`) | PASS (exit 0) |
| `npm run build` (vite) | PASS (~13 s) |

### Discrepancies (non-blocking, recorded for the coordinator)

1. **PR #50 is NOT in Draft state** (`isDraft: false` at verification time) while the AC-NLM-15..18 device-QA checklist is still fully unchecked — the device QA (memory ceiling, latency, offline cold start, long-session stability) remains outstanding. Recommend either returning the PR to Draft until the checklist is completed, or treating the checklist as a hard merge precondition. (Head at verification: `1eabbd8`; title still `[#49] …`.)
2. Residual theoretical micro-window: a user pair-tap landing between adopt's inner `currentPair()` check and the completion of `pipeline.switchPair` inside `applyEngineRebuild` is not serialized against `switchingRef` (adopt does not participate in that lock). This window is milliseconds (vs. a multi-minute download) and both guards plus the now-disabled selector make it unreachable in practice; noted for completeness, not a defect.
3. QA gates in this session ran with the coordinator's uncommitted TEMP debug edits present in the working tree (inert for tests/lint/typecheck/build; lint still exit 0).

### Final verdict rationale

The D1 fix implements the exact semantics required (silent no-op on stale pair, both windows covered, UI-level race closure with verified re-enable), adds a real end-to-end regression test over the actual pipeline, introduces no scope creep and no regressions, and all gates are green. Retry budget: 2/2 consumed — this QA round accepts the branch at head `1eabbd8` subject solely to the outstanding AC-NLM-15..18 device checklist.

---

## Dev: REAL llama.cpp core integrated (replaces the stub at runtime)

- **Milestone context:** device QA confirmed the full native chain works (badge "LLM · Native", generations flow through the plugin; stub echo visible). This round replaces ONLY the C-level call behind `canImport(llama)` — the stub stays intact for headless/CI builds without the package.
- **Package:** `llama.swift` (https://github.com/mattt/llama.swift), pinned **exactVersion 3.3.0** — SwiftPM wrapper that bundles the OFFICIAL llama.cpp prebuilt xcframework: **llama.cpp v1.3.0 (b13865)** — far past the April-2025 Qwen3 support landing, so the `llm-qwen3-0.6b-q4` GGUF is fully supported. Module layout: product `LlamaSwift` does `@_exported import llama`, so the C API module is named **`llama`** and `canImport(llama)` in LlamaCppCore.swift matches as-is. SwiftPM resolution + checksum verification succeeded (SHA-256 of the b13865 xcframework zip verified against the package manifest).
- **Project changes (ios/App/App.xcodeproj):** XCRemoteSwiftPackageReference `llama.swift` @ 3.3.0 (id 7AB8C023…), XCSwiftPackageProductDependency + PBXBuildFile `LlamaSwift in Frameworks` (ids 7AB8C022/21…), added to the target's packageProductDependencies and the project's packageReferences. `IPHONEOS_DEPLOYMENT_TARGET` bumped 15.0 → **16.4** (package minimum; device QA runs iOS 26 — no user impact). `Package.resolved` committed (pins 3.3.0 / revision 46339e6b).
- **Real implementation (LlamaCppCore.swift, `canImport(llama)` branch) — written against the ACTUAL b13865 header** (read from the resolved SourcePackages artifact, not from memory):
  - Load: `llama_model_load_from_file` with `load_mode = LLAMA_LOAD_MODE_MMAP` (the b13865 API replaced the old `use_mmap` bool with `enum llama_load_mode`) — mmap-backed, no full-file read (AC-NLM-2). Context: `n_ctx` from the JS layer (512), n_batch/n_ubatch = n_ctx.
  - Generation: NEW batch API (`llama_batch_ext_init/add_token/set_pos/set_output_logits` + `llama_process(LLAMA_PROCESS_TYPE_DECODE)`) — the old `llama_batch/llama_decode` are deprecated in b13865; explicit positions, clean KV cache per request (`llama_memory_clear(llama_get_memory(ctx), true)` — the MtEngine contract is stateless per call).
  - Chat template: `llama_chat_apply_template` with the GGUF-embedded template (equivalent of wllama's `jinja: true`); Qwen3 thinking hard-switch — when the template uses icode/icode reasoning markers, the assistant turn is seeded with an EMPTY think block (mirrors wllama's `enable_thinking: false`); residual reasoning blocks are stripped by the unchanged JS sanitizer (`sanitizeLlmOutput`).
  - Sampling: sampler chain — `temp` from the request (JS default 0.1, near-greedy) + `dist(LLAMA_DEFAULT_SEED)`; pure greedy at t<=0; stop at `llama_vocab_is_eog`; maxTokens cap (128 from the JS layer); cancellation polled between tokens (AC-NLM-7); still dispatched from the plugin's serial background queue (AC-NLM-3).
- **Verification:**
  - `xcodebuild -project ios/App/App.xcodeproj -scheme App -destination 'generic/platform=iOS' -allowProvisioningUpdates DEVELOPMENT_TEAM=DDGPCR4HJY CODE_SIGN_STYLE=Automatic build` → **BUILD SUCCEEDED (exit 0)** with the real core compiled in.
  - Real-path linkage PROVEN: `App.app/Frameworks/llama.framework` embedded (246 exported `_llama_*` symbols, incl. `_llama_model_load_from_file`, `_llama_process`, `_llama_batch_ext_init`); `App.debug.dylib` carries 31 UNDEFINED `_llama_*` symbols (backend_init/free, batch_ext_*, sampler_*, tokenize/piece) — LlamaCppCoreImpl is the compiled branch, and `isSupported()` will now report `core: "llama.cpp"` on device.
  - Stub path still compiles WITHOUT the package: `swiftc -typecheck ios/App/App/LlamaCppCore.swift` (canImport false → stub branch fully type-checked) — CI/headless builds unaffected; all 523 vitest tests still green, fake bridge untouched.
- **Behavior notes for device QA (AC-NLM-15..18 re-run with the real core):**
  - First load after persist: full-file SHA-256 verify (~460 MB, CryptoKit ≈1 s) + mmap model load + KV allocation — expect a few seconds cold; warm loads pay only the hash + mmap setup.
  - Sampling: temp 0.1 + random `dist` seed (wllama parity — no fixed seed); translations are near-greedy.
  - KV cache is cleared at the start of every generation (stateless prompts) — memory is bounded by n_ctx=512.

---

## Dev HOTFIX: device crash on the real core — concurrent decode on one context (D2)

- **Crash (device report, App-2027-01-01-145107.ips, iPhone15,3 / iOS 26.5):** EXC_BAD_ACCESS/SIGSEGV in `llama_batch_allocr::init(...) <- llama_context::decode <- LlamaCppCoreImpl.generate`, a few seconds into translating. FOUR concurrent threads inside generate at crash time: one in `kv_cache::clear` (llama_memory_clear), two in decode, one in `kv_cache::init_batch` — all on the SAME context.
- **Root cause:** `LlamaCppPlugin.generate` dispatched each call as its own `Task.detached` closure (NOT the serial inferenceQueue), while loadModel/dispose used the queue — overlapping JS generations (provisional + final segments, self-test) ran concurrent decode/kv-clear on one llama.cpp context, which is strictly single-threaded → segfault. The stub masked this (no real decode). Introduced in 9cc0a00 (the stub→real swap; the plugin's generate path predated it).
- **Fix — single serial executor + lock-protected cancel registry:**
  - ALL context-touching operations (loadModel, generate, unload) now run ON the ONE serial `inferenceQueue`; `generate` executes the decode SYNCHRONOUSLY inside `inferenceQueue.async` (Task.detached removed). Overlapping JS generate() calls queue up and each completes statelessly (KV cache cleared at generation start inside the core) — serialization is semantically transparent (the concurrency-contract check holds: LlmMtEngine MAY issue overlapping generates; they are queued, never interleaved).
  - `core` is now accessed ONLY on inferenceQueue (the stateQueue read in generate was a second race — removed).
  - **abort path:** flag-only, never a queue hop — a lock-protected registry (`cancelLock` + `generationCounter` + `cancelledGenerationIds`); abort() flags the current generation id and returns immediately (no deadlock behind a multi-second decode); the loop polls the flag between tokens and frees the compute early (AC-NLM-7). A generation cancelled while queued rejects GENERATION_CANCELLED at its first check; a cancelled generation's result is rejected even after the decode completed (never reaches the caption). Supersede: each newly issued generation cancels the previous id (compute freed early, same semantics as the old Task.cancel).
  - dispose(): flags the current generation (immediate) then hops to the queue — unload waits for the in-flight generation block to finish, so the context is never freed under a decode (inherent with the serial queue). deinit no longer touches the context (unknown thread); the JS dispose() path is the awaited release.
  - Core: `llama_backend_init/free` pairing guarded (`backendInitialized` flag — free only after a completed init); explicit CONCURRENCY CONTRACT doc on LlamaCppCoreImpl (no internal locking; caller must serialize).
- **Verification (headless vitest cannot execute Swift — device build instead):**
  - `xcodebuild -project ios/App/App.xcodeproj -scheme App -destination 'generic/platform=iOS' -allowProvisioningUpdates DEVELOPMENT_TEAM=DDGPCR4HJY CODE_SIGN_STYLE=Automatic build` → **BUILD SUCCEEDED (exit 0)**; real core still linked (llama.framework embedded; 31 undefined `_llama_*` symbols in App.debug.dylib).
  - `swiftc -parse` both files + `swiftc -typecheck LlamaCppCore.swift` (stub branch) clean.
  - npm gates unchanged: 44 files / 523 tests green; lint ✅; typecheck ✅; build ✅. NO test changes (headless suites drive the fake bridge and are unaffected by the Swift threading).
  - **Device re-verification REQUIRED (QA):** 10-minute session with rapid speech (provisional+final overlap), self-test button DURING a session, and pair switches — expect zero crashes; queued generations may add latency under overlap (each decode waits its turn), which is the correct, safe behavior.

---

## Dev HOTFIX 2: Qwen3 chain-of-thought leak on the real core (D3) + "LLM runtime not loaded" cascade

- **Symptom (device screenshot, de->vi, badge "LLM · Native" before failing):** the caption showed the model's English reasoning ("Okay, the user wants to translate the German sentence...") with NO think markers, so `sanitizeLlmOutput` (which only strips marker-delimited blocks) let it through; later the chain fell through to Bergamot with "LLM runtime for de->vi is not loaded — call loadPair() first" then "bergamot-de-en not installed" (expected — Bergamot packs are not on the device; the fallback chain itself worked).
- **Root cause CONFIRMED locally with a real-model harness** (see below): the empty-think prefill in LlamaCppCoreImpl.generate was gated on `prompt.contains(think-open-marker)` — but the rendered Qwen3 prompt (via `llama_chat_apply_template`, add_ass=true) ends at the bare assistant tag and contains NO think-open marker, so the prefill NEVER fired and Qwen3-0.6B reasoned freely even at temp 0.1. Secondary defects: the prefill was tokenized with parse_special=false (markers would not become special ids) and there was no logit bias, no render validation, no output guard.
- **Validation harness (local repro loop, kept at /tmp/llm-harness/):** tiny Swift CLI compiled with `swiftc -O` against the SAME llama.xcframework (macOS slice from the resolved SwiftPM artifact) and the SAME logic path (render via llama_chat_apply_template, prefill, sampler chain, n_ctx=512, EOG stop), run against the manifest-checksummed local GGUF /tmp/qwen3-0.6b-q4.gguf (sha256 cd47557a...548) with pipeline-shaped inputs (prompt.ts system + user with 2 context lines + sentence). Think token ids: open=151667, close=151668; their special pieces round-trip to the full marker text.
- **Harness results (the acceptance bar):** 10/10 varied German sentences (short/long/question/punctuation-heavy) x 3 fixed seeds (1, 7, 123) at TEMP=0.1 = 30/30 clean single-line Vietnamese outputs, ZERO reasoning, ZERO markers. Suppression also verified at TEMP=1.0: no reasoning even with a flattened distribution (translation quality degrades out-of-envelope at 1.0 — device runs near-greedy; the -inf bias is what was under test and it held). Known 0.6B-model quirk (not this defect): seed 7 / sentence 5 echoed the German input untranslated — same model as wllama, quality parity is the bar.
- **Fix (all five layers ported UNCHANGED from the harness into LlamaCppCore.swift, `canImport(llama)` branch):**
  1. Template path fails LOUDLY: two-pass `llama_chat_apply_template` throws if the sizing pass returns <=0 or the write pass writes <=0, AND if the rendered prompt lacks the im_start/im_end markers or does not end with the assistant turn tag (never continue unstructured).
  2. Correct empty-think prefill: EXACTLY ONE think open+close seeded before the completion — marker ids resolved via a strict tokenId helper (marker tokenizes to exactly ONE token whose special piece round-trips to the full marker text; ids 151667/151668 on this GGUF); prefill tokens = tokenize(thinkOpen + "\n" + thinkClose + "\n\n", parse_special=true), applied only when both ids resolve and appear in the prefill (5 extra prefill tokens, negligible vs n_ctx=512).
  3. HARD suppression: `llama_sampler_init_logit_bias` with -inf on the think-open token (looked up from the vocab, not hardcoded) added FIRST in the sampler chain, then temp, then dist — the model CANNOT enter reasoning even at high temperature (proven at TEMP=1.0).
  4. Decode loop defensive break if the sampled token ever IS a think open/close id; post-loop output guard strips residual think-block text (range-scan, unterminated block drops to end), collapses all whitespace runs to single spaces (the sanitizeLlmOutput single-line contract) and THROWS on empty (existing sanitizer + fallback handle it) — reasoning text can never be returned as a translation.
  5. Source hygiene: all marker literals in LlamaCppCore.swift are now built from unicode escapes so the file carries no raw marker bytes (hexdump-verified: 0 occurrences) — immune to the tooling mangling that hit the harness file earlier.
- **"LLM runtime not loaded" cascade — investigated and fixed (two real defects, both removed):**
  - (a) `src/mt/llm/nativeLlama.ts`: the runtime-level `generationSeq` guard threw "native generation dropped (disposed or superseded)" whenever a benign overlapping generate resolved late (provisional + final segments overlap legitimately) — the thrown error made `FallbackMtEngine` permanently switch the pair to Bergamot. REMOVED the seq check; only a disposed-guard remains before + after the await (the plugin serializes generations on its inference queue, so ordering is safe; overlapping live generations each complete statelessly). `generationSeq` deleted (also from dispose()).
  - (b) `ios/App/App/LlamaCppPlugin.swift` `nextGenerationId()`: the supersede-cancel (`cancelledGenerationIds.insert(currentGenerationId - 1)`) killed the still-queued provisional generation whenever the final segment was issued — same fallback cascade. REMOVED; superseding/stale-drop semantics stay owned by the pipeline (AC-8); only explicit abort(id)/dispose() flag-cancel remains. NOTE: this supersedes the D2 hotfix's "Supersede: each newly issued generation cancels the previous id" sub-bullet.
  - The "not loaded" banner itself fires from in-flight translate on a disposed engine during a context rebuild — benign noise; FallbackMtEngine left as-is.
- **Verification:** `swiftc -parse` + `swiftc -typecheck` (stub branch, package absent) clean; hexdump check 0 raw marker bytes; device build **BUILD SUCCEEDED (exit 0)** with the real core compiled in — proven by `nm -u App.debug.dylib`: 33 undefined `_llama_*` symbols (was 31; +`_llama_sampler_init_logit_bias`, `_llama_vocab_n_tokens`) and `llama.framework` embedded in App.app/Frameworks. npm gates: 44 files / 523 tests green (NO test changes), lint OK, typecheck OK, build OK.
- **Device QA expectations for re-run:** identical first-load profile to the real-core section above; sampling temp 0.1 (near-greedy) + random seed (wllama parity); captions must be single-line Vietnamese with zero reasoning text; a template/prefill anomaly now throws (brief fallback to the next engine) instead of leaking reasoning.

---

## Dev: LLM pack switched to Qwen3-1.7B-Q4_K_M (user-approved, rework round 3)

- **Decision:** the on-device LLM pack moves from `llm-qwen3-0.6b-q4` (484 MB) to **`llm-qwen3-1.7b-q4`** — same Qwen3 tokenizer family, same direct de<->vi instruct usage. Quality measured on the Mac with the /tmp/llm-harness battery: 0.6B = 2/10 correct translations, 1.7B = 10/10 on the same 10 sentences. All #49 infra (download -> native persist -> mmap -> generate) is model-agnostic; this is a data + constants change. n_ctx stays 512, maxTokens unchanged — no native-core code changes.
- **Manifest (public/models/manifest.json + manifest.local.json, and the gitignored ios/App/App/public mirrors via cap sync):** the new entry (`url` https://huggingface.co/lmstudio-community/Qwen3-1.7B-GGUF/resolve/main/Qwen3-1.7B-Q4_K_M.gguf, sha256 e0801cbd...b7e — coordinator-verified against the downloaded artifact, bytes 1282439328) was inserted directly after the OLD entry, which is KEPT. Rationale: the manifest is a plain list (no contract forbids unused entries; `ModelStore`/selection key everything by explicit pack id — `LLM_MT_PACK_ID` — so the extra entry is inert), and keeping it gives existing installs a resolvable history (their persisted web cache / native file still checksum-matches its manifest entry).
- **Constant + references:** `LLM_MT_PACK_ID` -> `llm-qwen3-1.7b-q4` (src/models/packIds.ts); every repo reference to the old id updated (src/shared/types.ts doc, scripts/fetch-models.mjs LLM_PACK section — new id/file/URL, min size check raised to 1 GB, tests/llm-engine.test.ts error-regex, tests/download-streaming.test.ts fixtures + comments, tests/llm-selection.test.ts manifest test now asserts the new URL + bytes band 1.2-1.4 GB + the EXACT coordinator-verified sha256, and asserts the retired 0.6B entry is still present). Stale "484 MB" comments in src/models (installer/sha256/downloader/checksum) and src/app/nativeLlmOffer.ts updated to ~1.3 GB. Offer banner (src/app/components.tsx) now formats GB when >= 1 GiB ("~1.2 GB, one-time") instead of "~1223 MB".
- **Migration behavior (verified, no code needed):**
  - Devices that already persisted the OLD pack natively: the new pack id has no meta (`store.getMeta('llm-qwen3-1.7b-q4')` empty) -> `nativeLlmPackAvailable` false -> the non-blocking OFFER fires (if online) -> existing download -> `persistLlmPackToNative` -> hot-switch flow runs for the 1.7B pack. No blocking-consent change (the #44 zero-download start is untouched).
  - The OLD native file is NOT orphaned: `clearAllWithNative` enumerates `store.listInstalled()` metas and the old pack's meta entry survives OQ-2 (web bytes deleted, meta kept), so a "Clear models" deletes `<llm-qwen3-0.6b-q4>.gguf`(+.sha256/.tmp) via `deleteModel` (per-pack-id path, verified in LlamaCppPlugin.swift). Until then the old 484 MB file stays on disk — documented, accepted (user can clear models).
  - No orphan path found: nothing enumerates the native Models dir globally; all lifecycle is per-pack-id.
- **Gates:** npm test 44 files / 523 tests green; lint OK; typecheck OK; build OK; device xcodebuild BUILD SUCCEEDED (exit 0). Two TEMP debug edits in src/app/App.tsx remain uncommitted as before.
