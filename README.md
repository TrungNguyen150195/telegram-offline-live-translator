# telegram-offline-live-translator

Telegram Mini App for **live, on-device voice translation** (German / English /
Vietnamese): streaming ASR (TinyASR WASM) with partial captions, in-browser MT
(Bergamot/Marian WASM, Firefox Translations models), no cloud AI APIs.
GitHub issue: [#2](https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/2).

## Stack (chosen in the PR for issue #2)

- **Vite + TypeScript + Preact**: ~13 kB gzipped app shell, instant cold start
  in Telegram's WebView; Preact keeps the bundle minimal vs React (Mini Apps
  load over the network on mobile).
- **Vitest** for unit/integration tests (headless, node environment — no mic,
  no WASM, no model downloads in CI; engines are mocked behind interfaces).
- **Dependency-free Node backend** (`server/index.mjs`) for initData
  validation + static serving of the built Mini App.

## Commands

```bash
npm install
npm test            # vitest run — full unit/integration suite (headless)
npm run typecheck   # tsc --noEmit
npm run lint        # eslint .
npm run build       # typecheck + vite build -> dist/
npm run dev         # vite dev server (http://localhost:5173)
TELEGRAM_BOT_TOKEN=<token> npm run server   # backend on :8787 (env-only token)
```

CI (`.github/workflows/ci.yml`) runs lint + typecheck + tests headless.

## Architecture

```
index.html ── loads Telegram WebApp SDK, then
src/main.tsx ── src/app/App.tsx (screens: loading / unsupported / session-invalid / ready)

src/telegram/    SDK wrapper (ready(), initData, backgrounding events), session auth client
src/features/    WebAssembly+SIMD / AudioWorklet / Worker / getUserMedia / version detection (AC-13)
src/audio/       getUserMedia -> AudioContext(16 kHz) -> AudioWorklet -> PCM chunks (AC-3/AC-4)
src/asr/         AsrEngine interface; TinyASR WASM plugs in here; MockAsrEngine for tests (AC-5)
src/mt/          MtEngine interface; Bergamot adapter; PivotTranslator (de<->vi via en) (AC-6/AC-7)
src/models/      Downloader (progress, Range resume, SHA-256), AtomicInstaller (Cache API),
                 ModelStore (reload-from-cache, storage indicator, clear) (AC-9/AC-10/AC-15)
src/session/     Caption state machine (generation tokens for AC-8), transcripts store
server/          POST /api/validate (HMAC-SHA256 vs TELEGRAM_BOT_TOKEN env) + static dist (AC-1/AC-2)
```

### Model assets (BA Resolved Decision 4)

Model packs (TinyASR language packs, Bergamot MT models) are published as
GitHub Release assets with SHA-256 checksums. The app fetches a manifest
(`public/models/manifest.json` placeholder in dev; production manifest
references the release assets), shows per-pack progress, resumes partial
downloads via HTTP Range, and installs atomically: bytes land under a
`partial:` key, are checksum-verified, and only then publish under `pack:`.
Cached packs are checksum-verified again on every load; "Clear cached
models" only removes model keys — user transcripts live in a separate
namespace and are never deleted.

### WASM engine integration point

`MockAsrEngine` (ASR) and `FakeMt`/`BergamotMtEngine` (MT) define the exact
interfaces the real TinyASR / bergamot-translator WASM runtimes must
implement (`feed()` + partial/final callbacks; `translate()` per direction).
The WASM glue is loaded from the installed packs at session start; until
those artifacts ship, the app shell runs on mocks so the full UI, state
machine, model pipeline and error states are exercisable.

### Latency instrumentation (AC-11)

`LatencyRecorder` marks audio-spoken -> partial-rendered and segment-end ->
translated-rendered. QA reads `window.__latencyReport()` in an instrumented
session (see `docs/ios-spike.md` checklist); budgets: partial <= 1.0 s,
translated p50 <= 2.5 s / p95 <= 4 s.
