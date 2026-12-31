# Model packs (real engines)

The app runs **TinyASR** (speech-to-text) and **Bergamot/Marian** (translation)
entirely in the browser as WASM. Model binaries are never committed to this
repository; they are downloaded once per machine with:

```bash
npm install          # also installs @browsermt/coeff-translator runtime (see below)
npm run fetch:models # approx. 260 MB, needs network once
```

> The package is `@browsermt/bergamot-translator` (the command above is a
> typo guard: the exact dependency is declared in `package.json`).

## What `npm run fetch:models` does

1. **WASM runtimes** → `public/wasm/` (git-ignored)
   - `tinyasr.wasm` + `tinyasr-relaxed.wasm` — official single-thread builds
     from [dkaraush/tinyasr](https://github.com/dkaraush/tinyasr) (pinned
     commit; override with `TINYASR_REF=<sha>`).
   - `bergamot-translator-worker.{js,wasm}` — copied from the npm package
     `@browsermt/bergamot-translator` (the same WASM Firefox ships).
2. **ASR packs** from HuggingFace `TelegramMessenger/TinyASR`:
   | pack id | upstream file | note |
   |---|---|---|
   | `tinyasr-de` | `fr-de.tzf.gz` | German ships in the fr/de pack |
   | `tinyasr-en` | `en-ru-uk.tzf.gz` | English is served by this pack, as in the official web demo |
   | `tinyasr-vi` | `vi.tzf.gz` | |
   Each ASR pack also embeds `silero_vad.onnx` (required by `tinyasr_load`).
3. **Bergamot MT packs** from Mozilla's model registry (Release builds, the
   same intgemm models Firefox Translations ships): `de-en`, `en-de`,
   `en-vi`, `vi-en` (model + lexicon shortlist + sentencepiece vocab; the
   model sha256 is verified against the registry).
4. **Piper neural TTS** (issue #9) — OPTIONAL packs, never required to start
   a session:
   - runtime assets → `public/wasm/piper/` (from the npm package
     `piper-tts-web`): `piper_phonemize.{wasm,data}` (espeak-ng-data
     included) and the onnxruntime-web wasm binaries under `piper/onnx/`.
     The piper-tts-web JS engine bundle is NOT copied — it is imported and
     bundled at build time (its dist file is a bundler-targeted build that a
     browser cannot load standalone).
   - voice packs (issue #9; issue #20 de/en lineup; issue #30 single voice
     per language — ONE voice speaks for ALL speakers):
     | pack id | voice | tier | gender |
     |---|---|---|---|
     | `tts-vi` | `vi_VN-vais1000-medium` (rhasspy/piper-voices, `vi/vi_VN/vais1000/medium`) | medium | F |
     | `tts-de` | `de_DE-thorsten-high` | high | M |
     | `tts-en` | `en_US-lessac-high` | high | F |
     Each ships as its `.onnx` + `.onnx.json` config in one BTPK container.
     The per-speaker variant packs (`tts-<lang>-2`, issues #14/#20/#22) were
     REMOVED in issue #30.

### Licenses

- **`vi_VN-vais1000-medium` (`tts-vi`)** — official rhasspy/piper-voices
  voice (the app's shipped v1 vi voice, restored by issue #30). License
  note: the per-voice license for the VAIS-1000 dataset is UNDOCUMENTED on
  the HF repo (`rhasspy/piper-voices` ships voices trained by the Piper
  project; no per-voice license file is published). The voice is voiced by
  the official Piper project and distributed via the official repo.
- `de_DE-thorsten-high` / `en_US-lessac-high`: official rhasspy
  voices, unchanged since issue #20.

Every pack is written as **one `.pack` container** (custom `BTPK` format —
see `src/models/packArchive.ts`) so the existing `ModelStore` pipeline keeps
its invariants: one blob per pack id, SHA-256 verified at install *and* on
every load, atomic install.

### Stale packs from older installs (issue #30)

- **Old variant packs (`tts-<lang>-2`)** still installed
  on a device from a pre-#30 build become INERT: the app only ever loads
  `tts-<lang>`; the stale blobs keep appearing in the storage panel (remove
  them manually there). No migration, no auto-delete, no re-offer — the
  variant-offer flow no longer exists.
- **A stale VPBank-era `tts-vi` pack** (the ~77 MB pack briefly shipped for
  issue #23) fails the SHA-256 check against the new manifest `tts-vi`
  entry on load; the error surfaces via the existing synthesis-error path
  and that utterance falls back to Web Speech. Delete + re-download
  `tts-vi` (via the storage UI + the neural-voice offer) to get the
  vais1000 voice again.

## Manifests

- `public/models/manifest.json` (committed) — production manifest. Its
  checksums are still `000…0` placeholders until artifacts ship on GitHub
  Releases; run `npm run fetch:models` and copy the printed sha256 values in
  when uploading release artifacts.
- `public/models/manifest.local.json` (git-ignored, written by the script) —
  dev override with real checksums and same-origin relative URLs. The app
  prefers it when present (`fetchManifestWithLocalOverride` in
  `src/models/planner.ts`), falling back with a plain 404 only.

## Engine selection

At session start (`src/engines/selection.ts`) the app uses:

- **real engines** when all packs required for the language pair are installed
  in the on-device cache **and** the WASM runtimes are present — including
  demo mode (a plain browser is exactly how real engines get verified);
- **mock engines** otherwise.

The active mode is visible in the header badge (`engine: real` /
`engine: mock`).
