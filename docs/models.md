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
   - voice packs (issue #9; issue #20 de/en lineup; issue #22 Vietnamese):
     - de/en from HuggingFace `rhasspy/piper-voices` (official repo only —
       issue #20 max-quality lineup, one female + one male per language):
       `tts-de` (de_DE-thorsten-high, M), `tts-en` (en_US-lessac-high, F),
       `tts-de-2` (de_DE-kerstin-medium, F — eva_k ships only x_low in the
       official repo, so the de female voice switched to kerstin, the
       user-chosen official female medium voice), `tts-en-2`
       (en_US-ryan-high, M) — each `.onnx` (~114–121 MB high, ~63 MB medium)
       + `.onnx.json` config in one BTPK container.
     - `tts-vi` / `tts-vi-2` — ONE multi-speaker VPBank VITS model
       ([CakeByVPBank/piper-pgl-v4-vi_VN-version39_epoch39](https://huggingface.co/CakeByVPBank/piper-pgl-v4-vi_VN-version39_epoch39),
       requested as `piper-v3-vietnamese-5speakers` — the HF repo was renamed
       and redirects; 257 h verified training data, 5 speakers, ~77.1 MB onnx,
       still far above the 20 MB `checkSize` minimum).
       The model is downloaded once and packed TWICE with a per-pack
       `speakerId` pin in the BTPK container header (mirrored into the
       manifest entries — AC-22.7.1/7.3):
       | pack id | speakerId | speaker |
       |---|---|---|
       | `tts-vi` | 0 | Ngọc Lan (femalenorth-01/default, female) — Speaker 1 baseline |
       | `tts-vi-2` | 2 | Quang Huy (malenorth-01, male Northern) — Speaker 2+ (issue #22 audition winner) |
       Pack ids are unchanged, so `neuralTtsPackId`, the variant-offer gates
       and the consent flow work untouched. The worker resolves the pin
       against the config's `num_speakers` (out-of-range pins wrap, they
       never crash — issue #22 edge case 1). de/en packs carry no pin and
       behave exactly as before (single-speaker, length_scale fallback).

### Licenses (issue #22, AC-22.8)

- **VPBank Vietnamese multi-speaker model (`tts-vi`, `tts-vi-2`): MIT** —
  declared on the model card
  (https://huggingface.co/CakeByVPBank/piper-pgl-v4-vi_VN-version39_epoch39).
  Source: the HuggingFace repo above; per-pack speaker pins as listed. The
  permissive license is compatible with shipping the pack on GitHub Releases.
- The retired rhasspy vi voices (`vi_VN-vais1000-medium`,
  `vi_VN-25hours_single-low`) had no clearly documented per-voice license;
  they are no longer fetched for vi. de/en rhasspy voices are unchanged.

Every pack is written as **one `.pack` container** (custom `BTPK` format —
see `src/models/packArchive.ts`) so the existing `ModelStore` pipeline keeps
its invariants: one blob per pack id, SHA-256 verified at install *and* on
every load, atomic install.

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
