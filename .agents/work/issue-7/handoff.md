# GitHub Issue #7 — Text-to-speech playback of translated captions
- **Type:** Requirement (enhancement)
- **Issue:** #7 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/7)
- **Branch:** rides on `feat/issue-2-real-wasm-engines` (stacked on unmerged PR #6 — same UI surface; commits tagged `(#7)`, PR #6 body updated to reference `Re #7`)
- **Current Stage:** DEV
- **BA Specification:** see issue #7 body (AC-TTS-1..6 written at intake; no open business questions — behavior fully specified: toggle, speaks finalized translated captions only, target-language voice via Web Speech API, cancel on stop/pause/switch/hide, persistence via localStorage, graceful fallback when no voice, no network calls).
- **Implementation notes for Dev:**
  - Web Speech API (`speechSynthesis`) only — no cloud TTS (AC-TTS-5, product invariant).
  - Speak EXACTLY once per finalized translated caption; never partials (dedupe by segment id).
  - Cancel in-flight speech on stop/pause/pair-switch/tab-hide (consistent with AC-8/AC-16).
  - Target locale per pair: de→vi speaks vi, etc.; pick best available voice; fallback + one-time hint when none (AC-TTS-6).
  - Toggle state in localStorage (separate namespace from transcripts/model keys).
  - Tests: mock `speechSynthesis` (vitest) — utterance text/lang/rate, once-only, cancel paths, persistence, no-voice fallback.

## Dev Implementation (issue #7 — TTS playback of translations)

### Files
- `src/speech/tts.ts` (NEW) — `createSpeaker(options)` service wrapping `speechSynthesis` behind an injectable interface (synth + storage injectable for headless tests). API: `speakFinalized(segmentId, text, targetLang)` (deduped by segment id — speaks exactly once per finalized segment), `cancel()`, `setEnabled(bool)` persisted under localStorage key `speech.v1` (NOT the transcripts namespace), `get enabled`, `reset()` (clears dedupe + cancels — used on pair switch), `hasVoiceFor(lang)`, `TARGET_LOCALES` (de→de-DE, en→en-US, vi→vi-VN, prefix best-match). Fallback default voice + one-time hint per target language via `onHint` callback. `defaultUtterance` guards absent `SpeechSynthesisUtterance`. Zero network calls — Web Speech API only (AC-TTS-5).
- `src/app/App.tsx` — speaker via `useMemo(createSpeaker)`; `onTranslated` pipeline dep maps the translated pair's target language → `speaker.speakFinalized` (finalized-only by construction, dedupe in speaker); `cancel()` on stopSession + backgrounding hook; `reset()` on hotSwitchPair apply; `speakOn`/`speechHint` state; dismissible info banner for the one-time no-voice hint; `<SpeechToggle>` rendered with the LanguageSelector.
- `src/app/components.tsx` — NEW `SpeechToggle` button (speaker glyph, `aria-pressed`, accessible label) near the language selector.
- `src/app/styles.css` — `.row`, `.tts-toggle`, `.tts-toggle.on`, `.banner.info`.
- `src/asr/pipeline.ts` — deps gained `onTranslated?(segmentId, translatedText, pair)` emitted on finalized TRANSLATED events (stale post-switch events dropped).
- Tests: `tests/speech.test.ts` (14) — speak-once, locale mapping, OFF = silence, persistence, cancel/reset, no-voice fallback + one-time hint, empty text, missing synth never crashes; `tests/pipeline-tts.test.ts` (3) — onTranslated once per finalized segment, stale events dropped, two finals → two events.
- Demo banner copy no longer claims "with mock engines" (engine badge shows the actual mode).

### Behavior mapping to ACs
- AC-TTS-1 toggle persisted (`speech.v1`); AC-TTS-2 exactly-once per finalized translated caption, partials never spoken (dedupe + TRANSLATED-only hook); AC-TTS-3 target locale of the current pair; AC-TTS-4 cancel on stop/pause/switch/tab-hide; AC-TTS-5 no cloud endpoints; AC-TTS-6 graceful fallback + one-time hint.

### PR note
- Implemented on the existing branch `feat/issue-2-real-wasm-engines` (stacked on unmerged PR #6, same UI surface); PR #6 body updated with "Re #7". Commits tagged `(#7)`.

### Verification
- Gates local: lint ✅, typecheck ✅, test 153/153 ✅ (23 files), build ✅. CI intentionally not watched per instructions.

## QA Verification (issue #7, head `325e3f2`)
- **Verdict: PASS** (code-level, headless). Clean detached worktree at exactly `325e3f2` (matches PR #6 headRefOid), `npm ci` first. No CI watched (user exclusion), no state changed.
- **Gates:** lint PASS · typecheck PASS · `npm test` PASS — **23 files / 153 tests** (136 + 17 new: speech 14, pipeline-tts 3) · build PASS (shell 49.22 kB / 18.20 kB gzip).
- **Scope:** `git diff 9aa30a8...325e3f2` = 8 files, +605/−2, all declared; server/src/server/models/ASR-worker internals 0-diff; pipeline change additive only.
- **AC-TTS-1..6 all PASS** (persistence key `speech.v1` no-collision; exactly-once dedupe by segment id; partials structurally excluded; cancel on stop/backgrounding/switch; zero network calls in the TTS path — grep clean; fallback voice + one-time hint; missing speechSynthesis → no crash).
- **Regression invariants hold:** pipeline AC-8 semantics unchanged; hook ordering clean (TDZ fixed); all prior regression suites (pivot, initialPair, pair-switch, MT-timeout) present and green.
- **Coordinator E2E (real Chrome, fake German mic, real engines):** toggle works; with TTS on + de→vi, every finalized translation spoken with Vietnamese text + `vi-VN` locale; toggle off → zero calls; state persists across reload.
- **Non-blocking follow-ups:** (1) speech queue is unbounded — consider speak-only-latest policy; (2) Chrome async voice loading may cause one spurious no-voice hint per language per session (no `voiceschanged` listener); (3) hint state is per-session, decide if once-ever is wanted.

## Dev Implementation — fix: async voice loading + local-voice preference (QA follow-up #2)

### Root cause
Chrome populates `speechSynthesis.getVoices()` asynchronously (0 voices at page load, full list after `voiceschanged`). The speaker's first `speak` saw an empty list, used the fallback (default, English-sounding) voice for the target language, and fired the no-voice hint spuriously. On the user's Mac a proper local Vietnamese voice ("Linh", vi-VN, localService=true) existed — it just had not loaded yet. Additionally, Chrome lists server-backed "Google" network voices which would silently violate the zero-cloud promise (AC-TTS-5).

### Fix (`src/speech/tts.ts`)
- Voice is re-picked on EVERY `speakFinalized` — a fallback decision made while the list was empty is never latched; once voices load, subsequent speaks use the matching voice automatically.
- `voicesLoaded` state tracked via the injectable `voiceschanged` listener (`addEventListener` optional on `SpeechSynthesisLike`) or first non-empty `getVoices()`.
- No-voice hint deferred: fires only when the list is populated with no eligible match, or `voiceschanged` fired, or a grace period (default 2000 ms, injectable `graceMs`/`now` for tests) elapsed on a still-empty list. One-time per language as before; never fires spuriously.
- LOCAL-VOICE PREFERENCE (closes hidden AC-TTS-5 gap): `localService === false` voices (Chrome's server-backed Google voices) are EXCLUDED entirely — a network-only match counts as no match (fallback + hint); among eligible voices `localService === true` is preferred. Documented in code + here: TTS stays 100% offline.
- Actionable hint copy: names the missing locale and points to macOS System Settings > Accessibility > Spoken Content > System voice > Manage Voices (plus Windows/Linux equivalents).

### Tests (`tests/speech.test.ts`, 14 -> 19)
New async/local describe block: (a) fallback before voices load without latching, correct vi voice after voiceschanged, no spurious hint; (b) hint fires exactly once only when the loaded list genuinely lacks a match (+ actionable copy assertions); (b2) empty list past grace period hints once, never re-hints; (d) local vi voice preferred over a Google network vi voice; (e) network-only vi voice treated as no match (fallback + hint, network voice never used). All 14 prior speech tests unchanged and green.

### Verification
- Gates local: lint ✅, typecheck ✅, test 158/158 ✅ (23 files), build ✅. CI intentionally not watched.

## Dev Implementation — fix: prefer enhanced/premium local voices (voice-quality follow-up)

User feedback: TTS pronunciation is correct (local Linh/vi-VN picked since the async-voice fix) but sounds robotic — the macOS BASIC Linh voice. macOS installs "Linh (Enhanced)" as a separate getVoices() entry once the user adds it via System Settings > Accessibility > Spoken Content > System voice > Manage Voices.

### Fix (`src/speech/tts.ts` pickVoice)
- Within each match tier (exact locale, then language prefix), the preference order is now: local + enhanced/premium name -> enhanced/premium name -> local -> any eligible. Heuristic: case-insensitive /enhanced|premium|elite/ on the voice name. Network voices (`localService === false`) remain excluded (zero-cloud, AC-TTS-5); the rest of the fallback chain is unchanged.
- Once the user installs "Linh (Enhanced)", the app picks it automatically on the next speak — no setting, no reload (voices are re-picked on every speak).

### Tests (175 -> 178; +3 in tests/speech.test.ts)
(a) two local vi voices "Linh" + "Linh (Enhanced)" -> picks Enhanced; (b) single basic voice unchanged; (c) case-insensitive "ENHANCED" and "(Premium)" markers picked over the basic voice.

### Verification
- Gates local: lint ✅, typecheck ✅, test 178/178 ✅ (24 files), build ✅. CI intentionally not watched.
