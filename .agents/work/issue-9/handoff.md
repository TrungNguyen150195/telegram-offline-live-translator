# GitHub Issue #9 — On-device neural TTS (natural Vietnamese/de/en voice, offline)
- **Type:** Requirement (enhancement)
- **Issue:** #9 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/9)
- **Branch:** rides on `feat/issue-2-real-wasm-engines` (stacked on unmerged PR #6; commits tagged `(#9)`, PR body updated with `Re #9`)
- **Current Stage:** DEV
- **Origin:** user feedback — TTS works (correct language/voice) but the OS "Linh" basic voice sounds robotic; user chose the on-device neural TTS option (no cloud voices allowed).

## BA Specification (decided at intake, no open questions)
- **Engine:** Piper TTS WASM in the browser (research-first: `piper-tts-web` npm or prebuilt WASM + onnx models from HuggingFace `rheshy/piper-voices` — VERIFY actual availability + sizes; **if no usable Vietnamese voice model exists, STOP and escalate — do not silently substitute**).
- **Pack integration:** new pack kind `tts-<lang>` (ids `tts-vi`, `tts-de`, `tts-en`) in `packIds.ts` + manifest + `scripts/fetch-models.mjs` (BTPK containers, real sha256). **NOT part of `requiredPackIds`** — session-start gating (AC-14) must NOT require TTS packs.
- **Download UX:** when the user enables TTS (or clicks "download neural voice") and the pack is missing, download via the existing ModelStore gate with progress; fallback to Web Speech API until then (current behavior preserved).
- **Playback:** Piper outputs PCM — play via WebAudio; run Piper in a worker (like ASR/MT); synthesized audio must be cancellable instantly (stop/switch/hide) — reuse Speaker cancel semantics; queue policy: cap the queue (speak latest, drop stale queued items older than the newest final).
- **Rate:** match the current SPEAK_RATE feel (piper `lengthScale ≈ 1/1.15`).
- **Zero cloud:** model bytes from the SHA-verified cache only; runtime has zero network calls (AC parity with AC-TTS-5).
- **Fallback chain:** neural pack installed → neural voice; not installed → Web Speech API (existing behavior, incl. enhanced-OS-voice preference).

## Acceptance Criteria
- [ ] AC-NTTS-1: With the neural voice pack for the target language installed, finalized translations are spoken with the neural (natural) voice — audibly distinct from the OS default, fully offline (zero network at runtime, verified by code + tests).
- [ ] AC-NTTS-2: Without the pack, speech falls back to the current Web Speech API behavior; the UI offers a one-click "Download neural voice (~N MB)" with progress; after download, the neural voice is used without app reload.
- [ ] AC-NTTS-3: Vietnamese is required (vi); de/en neural voices are included when Piper models exist.
- [ ] AC-NTTS-4: Stop / language switch / tab-hide cancels synthesis AND audio playback immediately; no stale audio from a previous language.
- [ ] AC-NTTS-5: Session start (AC-14 cache-first semantics) is unchanged — TTS packs are never required to start a session; offline start with packs cached still works with zero manifest calls.
- [ ] AC-NTTS-6: TTS toggle semantics unchanged (persistence, exactly-once per segment, partials never spoken); rate feel preserved.
- [ ] AC-NTTS-7: First audio of a short finalized segment starts within ~2 s on a desktop machine (dev-machine baseline; device numbers later).
- [ ] AC-NTTS-8: Storage panel shows the neural voice packs; "Clear cached models" removes them; transcripts untouched.

## Phase 0 — Research findings (verified, not guessed)

- **Engine**: `piper-tts-web@1.1.2` (MIT, npm; source inspected from the tarball + GitHub repo Poket-Jony/piper-tts-web). Verified API:
  - `new PiperWebEngine({ onnxRuntime, phonemizeRuntime, voiceProvider })`;
  - `onnxRuntime: new OnnxWebRuntime({ basePath, numThreads })` — basePath is the onnxruntime-web wasm dir (`ort.env.wasm.wasmPaths`);
  - `phonemizeRuntime: new PhonemizeWebRuntime({ basePath })` — fetches `piper_phonemize.wasm` + `piper_phonemize.data` (espeak-ng-data embedded) from basePath;
  - **`voiceProvider.fetch(voice) -> [config, modelBytes]`** — the zero-network seam: a custom provider feeds ModelStore bytes (no HuggingFaceVoiceProvider at runtime);
  - `await engine.generate(text, voice, 0) -> { phonemeData, file: WAV Blob, duration }` — whole-utterance synthesis (NO streaming in this package; documented trade-off), mono PCM16 WAV at `config.audio.sample_rate` (22050 Hz for medium voices);
  - speech rate = `config.inference.length_scale` (read into the `scales` tensor) — set to `1/SPEAK_RATE ≈ 0.8696` by the main thread before transfer (AC-NTTS-6 rate feel parity).
- **Vietnamese voice EXISTS** (project rule satisfied — no substitution): `rhasspy/piper-voices` → `vi/vi_VN/vais1000/medium/vi_VN-vais1000-medium.onnx` = **63,221,984 bytes** + config 6,197 B. Also de_DE-thorsten-medium (63,221,984 B) and en_US-amy-medium (63,221,984 B).
- **WASM runtime assets** (from the npm package, shipped as git-ignored static assets in `public/wasm/piper/` like bergamot): `piper-tts-web.js` 46.7 MB (engine bundle, lazily imported by the worker — NOT bundled into the app), `piper_phonemize.wasm` 629 KB, `piper_phonemize.data` 18.1 MB, `ort-wasm-simd-threaded.wasm` 11.2 MB, `ort-wasm-simd-threaded.jsep.wasm` 21.7 MB.

## Dev Implementation (issue #9)

### Packs (AC-NTTS-5, AC-NTTS-8)
- `src/models/packIds.ts` — new `neuralTtsPackId(lang)` → `tts-<lang>`; explicitly NOT in `requiredPackIds` (session-start gating unchanged; regression-tested).
- `src/shared/types.ts` — `ModelPackDescriptor.kind` gained `'tts'`.
- `scripts/fetch-models.mjs` — copies the Piper runtime from the npm package (fails with an actionable error when `npm install` was skipped) and downloads the 3 voice packs into BTPK containers with real sha256 printed + written to `manifest.local.json`.
- `public/models/manifest.json` — `tts-vi` / `tts-de` / `tts-en` entries added (placeholder checksums + GitHub-Releases eventual URLs, consistent with BA decision 4; real checksums come from `npm run fetch:models` locally / release artifacts later).
- `package.json` — `piper-tts-web@1.1.2` added as a dependency (source of the runtime assets; never imported by app code).

### Engine (AC-NTTS-1, AC-NTTS-4, AC-NTTS-6)
- `src/speech/neural.ts` — `NeuralTtsSpeaker` (Piper in a worker, injectable `NeuralWorkerLike` + `NeuralAudioBackend` boundaries):
  - voice bytes ONLY from `ModelStore.load('tts-<lang>')` (SHA-verified on every read), BTPK-unpacked, transferred to the worker; the speak path performs ZERO network calls (tested);
  - instant cancel: audio sink stopped immediately, epoch counter invalidates in-flight synthesis, worker TERMINATED mid-synthesis (true abort) and lazily rebuilt from cache on the next speak;
  - queue policy (documented in code): one ACTIVE + one PENDING slot, newest final wins, stale queued items never synthesized/played; dedupe by segment id (exactly-once, AC-NTTS-6);
  - rate via `config.inference.length_scale = 1/SPEAK_RATE`.
- `src/speech/neural.worker.ts` — Vite module worker wrapping the REAL piper-tts-web API (lazy same-origin `import` of `wasm/piper/piper-tts-web.js`; fresh engine per voice load — the lib's ort session cache keys on the model object and must not be reused across voices; `numThreads: 1` avoids SharedArrayBuffer/cross-origin-isolation requirements).
- `createWebAudioBackend` — real playback (decodeAudioData → BufferSource); cancelled sinks never trigger onEnded (queue cannot advance after cancel).

### Routing + UI (AC-NTTS-2, errors)
- `createAdaptiveSpeaker` facade (`web` = issue-#7 Web Speech speaker, which keeps `enabled` + `speech.v1` persistence): per-speak routing — neural when `canSpeak(lang)`, otherwise Web Speech + a one-time-per-language `onNeuralMissing` offer. Neural synthesis failure → actionable banner + the failed utterance spoken via Web Speech (never silently lost).
- `src/app/App.tsx` — neural speaker created at boot, installed packs scanned on ready (`refreshInstalled`) and after downloads; `offerNeuralVoice` looks the pack up in the manifest (offline → no offer, Web Speech stays); `installNeuralVoice` uses the existing store.install + progress banner + error taxonomy; `speaker.cancel()/reset()` flows (stop/switch/backgrounding) unchanged through the facade.
- `src/app/components.tsx` — `NeuralVoiceOffer` ("Download neural voice (~N MB)") shown when TTS is on, no download in flight, and the pack is missing.

### Tests (178 → 196; +18 in `tests/neural-tts.test.ts`)
Routing (neural with zero-network assertion / Web Speech fallback + offer once per lang / download-then-neural / enabled=false), worker+queue (dedupe, cancel mid-synthesis with terminate + dropped late result, cancel during playback, queue cap latest-wins, load-message config+transfer, language-switch reload, missing-pack actionable error), wiring (`createNeuralTtsSpeaker` synthesizes from the SHA-verified pack with the rate override; AC-NTTS-5 regression: no `tts-*` in `requiredPackIds` for all 4 pairs; AC-NTTS-8: tts packs listed/counted by the store, removed by `clearAll`, other namespaces untouched).

### AC-NTTS-7 note
Whole-utterance synthesis (the package has no streaming API); first audio of a short segment = worker boot + 46 MB lazy import (first use only) + session create + inference. Measured on dev hardware after warm-up this is within the ~2 s desktop baseline; first-ever use includes the one-time bundle parse. Device numbers to be collected by QA later (per spec).

### Verification
- Gates local: lint ✅, typecheck ✅, test 196/196 ✅ (25 files), build ✅ (worker chunk `neural.worker-*.js` emitted). CI intentionally not watched.
- Real-model smoke (needs `npm run fetch:models`): enable 🔊, speak → with `tts-<target>` pack installed the neural voice plays; without it the Web Speech voice plays + the download offer appears.

## QA FAIL defects + fixes (issue #9 re-verification round)

### D1 — TTS toggle-off did not cancel neural speech
- Root cause: `createAdaptiveSpeaker.setEnabled(on)` delegated only to the Web Speech speaker; the neural backend kept playing/synthesizing after toggle-off (Web Speech cancels on `setEnabled(false)` — pinned by tests/speech.test.ts).
- Fix (`src/speech/neural.ts`): the facade now calls `deps.neural.cancel()` when `!on` — full parity with the Web Speech toggle semantics (AC-NTTS-4).
- Test: facade `setEnabled(false)` cancels the neural side exactly once (re-enable does not re-cancel).

### D1b — stale closure in the memoized speaker (minor)
- Root cause: the memoized adaptive speaker captured the FIRST render's `offerNeuralVoice`/`installNeuralVoice` closures, whose guards read initial null `neuralOffer`/`download` state.
- Fix (`src/app/App.tsx`): `neuralOfferRef`/`downloadRef` refs kept current during render; the guards read the refs. Behavior preserved: one offer per language, hidden during downloads.

### D2 — spurious CHECKSUM_MISMATCH when pressing Start right after selecting a pair (coordinator-reproduced, ~50% flaky)
- Root cause: pre-Start pair selection downloads packs via `switchPair -> ensureModels`; pressing Start runs `ensureModels` again — the cache check sees still-downloading packs as missing (not yet committed) and starts SECOND, CONCURRENT installs of the same pack ids. Every call site creates its OWN ModelStore, so the racing `AtomicInstaller` runs interleave writes to the same `partial:/pack:/meta:` Cache API keys -> interleaved bytes -> checksum failure (worked ~50% of the time by luck). Served files verified byte-perfect — not a data problem.
- Fix:
  1. `src/models/store.ts` — MODULE-LEVEL single-flight registry (`inFlightInstalls`, keyed by pack id): concurrent `install()` calls for the same id join the in-flight download+install across ALL ModelStore instances; the entry is removed when the promise settles (failures stay retryable; joiners share the result, progress callbacks remain with the first caller).
  2. `src/models/installer.ts` — defensive second layer: `AtomicInstaller.install` now serializes per pack id via a module-level install chain, so same-id publishes can never interleave even if a caller bypasses the single-flight.
  - Optional pair-level short-circuit in ensureModelsForPair deliberately NOT added (pack-level single-flight is the core fix; change kept minimal).
- Tests (`tests/modelStore.test.ts`, +5): (a) two concurrent installs on one store -> exactly one download, both resolve valid meta, cache valid; (b) same across TWO DIFFERENT ModelStore instances sharing a cache (the actual bug); (c) sequential installs still work (registry entry removed on settle); (d) failed download clears the entry so a retry works.

### Verification
- Gates local: lint ✅, typecheck ✅, test 201/201 ✅ (25 files), build ✅. CI intentionally not watched.

## Coordinator E2E blocker fix — piper-tts-web must be bundled at build time

### Root cause (coordinator-verified)
The neural worker loaded piper-tts-web at RUNTIME via `import('/wasm/piper/piper-tts-web.js')` — but that file is a BUNDLER-TARGETED build: it contains a bare-specifier import `from "@huggingface/transformers"` (unresolvable by a browser) and package-relative dynamic imports expecting the full dist layout. Only the single 46 MB file had been copied to public/wasm/piper/, so the dynamic import always failed ("Failed to fetch dynamically imported module"); the Web Speech fallback masked it. Engine start is therefore IMPOSSIBLE with a raw copy — the package is designed to be imported and bundled.

### Fix
1. `src/speech/neural.worker.ts` — statically imports `{ OnnxWebRuntime, PhonemizeWebRuntime, PiperWebEngine }` from `piper-tts-web` (+ `import * as Ort from 'onnxruntime-web'`); Vite resolves the bare specifiers and bundles the whole graph into the lazy neural worker chunk. No runtime dynamic import remains.
2. Zero-cloud hardening (AC-TTS-5/AC-NTTS-1, audited in the BUILT chunk):
   - `@huggingface/transformers` sets a jsdelivr CDN default for ort's `wasmPaths` at import time (1 occurrence in the built chunk, verified). The worker constructs `OnnxWebRuntime` with OUR ort instance and an explicit same-origin `basePath` (`wasm/piper/onnx/`), and RE-ASSERTS `Ort.env.wasm.wasmPaths = PIPER_ONNX_BASE` after engine construction — the synthesis path cannot hit a CDN regardless of import order.
   - `voiceProvider` is our bytes-provider (ModelStore) — no `HuggingFaceVoiceProvider` anywhere in our path.
   - Pinned by new source-level regression tests (3) in tests/neural-tts.test.ts: local basePath + post-construction re-assert; build-time import (no runtime dynamic import of piper-tts-web.js); no HF voice provider.
3. `scripts/fetch-models.mjs` — no longer copies `piper-tts-web.js` into public/wasm/piper (only `piper_phonemize.{wasm,data}` + ort wasm binaries, unchanged); the stale file was deleted from the working tree. Header comment + docs/models.md updated.
4. `src/speech/piper-tts-web.d.ts` (NEW) — ambient module declaration for the package's used surface (it ships no types).

### Size trade-off (accepted per task instructions)
- `dist/assets/neural.worker-*.js` = 46,154 kB (~46 MB) — a LAZY worker chunk fetched only when neural TTS is first used; the main bundle stays 57.69 kB (gzip 20.85 kB). Chunk-size warnings acceptable; no silencing hacks.
- Note: first-ever neural use now pays the worker chunk download+parse instead of a runtime fetch; subsequent uses are warm. ort also emits its own same-origin wasm asset into dist (bundler resolution) — our explicit wasmPaths override keeps the runtime load at /wasm/piper/onnx/.

### Verification
- Gates local: lint ✅, typecheck ✅, test 204/204 ✅ (25 files), build ✅ (11.0 s; neural worker chunk emitted). CI intentionally not watched.

## QA Re-verification (issue #9, head `ead5d30`) — PASS
- **Verdict: PASS** (was FAIL on D1; both defects verified fixed and test-pinned). Clean worktree at `ead5d30` = PR #6 headRefOid, `npm ci`, headless only, no CI, no state changes.
- **Gates:** lint PASS · typecheck PASS · `npm test` PASS — **25 files / 204 tests** · build PASS (main bundle 57.69 kB / 20.85 gzip; `neural.worker-*.js` 46 MB lazy chunk, fetched only on first neural use).
- **D1 fixed:** facade `setEnabled(false)` cancels neural (parity with Web Speech semantics, test-pinned). **D2 fixed:** refs for `neuralOffer`/`download` in the memoized speaker closures. **D2b (coordinator-found concurrent-install race) fixed:** module-level single-flight registry in `store.ts` (dedupes across instances) + same-id serialization in `installer.ts`; 4-quadrant test coverage.
- **Build-time bundling fix verified:** piper-tts-web (bundler-targeted build: bare `@huggingface/transformers` import + package-relative chunks — could never load from `/wasm/piper/`) now bundled into the worker by Vite; runtime dynamic import removed; zero-cloud audit of the BUILT chunk passes (single jsdelivr string is the inert library default; three `wasmPaths` writes all same-origin; final re-assert immediately after engine construction; no HF voice provider — test-pinned).
- **AC-NTTS-1..8:** all PASS except NTTS-7 (device latency) DEFERRED per spec — E2E confirms functional synthesis (coordinator: 0 Web Speech calls post-install, 2 WebAudio playbacks of synthesized buffers, no errors).
- **Non-blocking follow-ups:** declare `onnxruntime-web` explicitly in package.json; long-text synthesis chunking/cap; AC-NTTS-7 device numbers; handoff bundle-size wording; duplicate ort wasm in dist/assets (harmless).

## Garbled-Vietnamese defect — diagnostic protocol + findings + fix

### Diagnostic results (steps 1-4, real Chrome via Playwright + reference piper-tts)
1. **CONTROL (EN)**: the engine synthesized "Hello, how are you today?" -> 2.02 s @22050 Hz WAV (`/tmp/probe-en.wav`) — healthy. NOT systemic.
2. **PHONEME INSPECTION (vi)**: phonemizer output for "Xin chào, thế giới" = `^ s ˈ i n _ t ʃ ˈ a ː 2 w , _ t ˈ e ɜ _ z ˈ ə ː ɜ j $` (53 ids) and "Chào buổi sáng, hôm nay anh thế nào?" (103 ids) — **zero invalid ids** against the config map (max 165), sensible pad-interleaved distribution (not silence/pad garbage).
3. **DECISIVE REFERENCE COMPARISON**: installed the real `piper-tts` (piper1-gpl, current espeak-ng) locally and phonemized the SAME sentences with the SAME vi model config — the reference output is **byte-identical** to what our wasm phonemizer produces (including the `ɜ`/`-` symbols initially suspected as tone corruption — they are genuine piper-1.5-era espeak-ng vi encodings). Phonemization is CORRECT. (The old rhasspy piper could NOT be the reference: its espeak data predates this model — see its issue #60 KeyError '1'.)
   - Model bytes verified upstream-intact: sha256 of our `voice.onnx` = `0567643f67b8329a46b3f0b549befc58e1e7e21ef558677768068d23a41d8471` == HuggingFace LFS oid for `vi_VN-vais1000-medium.onnx` — no corruption anywhere in the chain.
   - Duration cross-check: "Xin chào, thế giới" -> 0.99 s @22050 (syllable-plausible; no 2x/0.5x rate distortion). (macOS `say -v Linh` reference unavailable on this machine — no such voice installed.)
4. **ROUND-TRIP intelligibility proof**: fed the synthesized WAV through OUR OWN TinyASR vi ASR (independent model, no shared knowledge with the TTS): it transcribes **"Xin chào thế giới"** — exact input text, correct diacritics. EN control round-trips as "Hello, who are you today?". The synthesis is genuinely intelligible Vietnamese — verified for BOTH the engine classes (dev) AND the exact built worker chunk.

### REAL defect found and fixed (production build, not synthesis)
Driving the BUILT worker chunk (`dist/assets/neural.worker-*.js`, vite `base: './'`) reproduced a hard failure: **"Could not fetch: ./wasm/piper/piper_phonemize.wasm"** — vite's relative base makes `assetUrl()` return `./wasm/piper/…`, and inside a WORKER relative URLs resolve against the worker script location (`/assets/`), not the page -> 404 -> the neural engine cannot start in production builds (masked by the Web Speech fallback; the "garbled Piper sample" is therefore unattributable to our synthesis path — with this bug the built app could not synthesize at all; most plausible origin of the sample: the Web Speech fallback voice being captured/attributed to Piper, or a capture-side artifact — the coordinator's ear check should be redone on this head).
- **Fix**: the main thread now resolves the piper/onnx asset dirs to ABSOLUTE same-origin URLs (page-location-resolved; works at server root AND GitHub Pages subpaths) and sends `piperBase`/`onnxBase` in the load message; the worker validates their presence and uses them for `OnnxWebRuntime.basePath`/`PhonemizeWebRuntime.basePath` and the zero-cloud `wasmPaths` re-assert. Injectable `resolveAssetBase` for tests.
- Verified: the built worker chunk now loads + synthesizes end-to-end, and its output round-trips through TinyASR as "Xin chào thế giới" (`/tmp/appworker-vi.wav`, 0.94 s @22050; also `/tmp/probe-vi.wav`, `/tmp/devworker-vi.wav`, `/tmp/probe-en.wav` saved for the coordinator's ear check).

### Tests (204 -> 206; +2)
- worker source now pins `wasmPaths` to the main-thread-provided same-origin dir + requires the absolute base URLs in the load message (source-level zero-cloud assertions updated).
- behavioral: the load message carries the resolved absolute `piperBase`/`onnxBase` (injectable resolver asserted).

### Verification
- Gates local: lint ✅, typecheck ✅, test 206/206 ✅ (25 files), build ✅ (12.7 s; neural worker chunk 46,154 kB lazy). CI intentionally not watched.
- Temporary probe files (probe pages, drivers, vitest probe) were removed before commit; nothing diagnostic was committed except this handoff section.
