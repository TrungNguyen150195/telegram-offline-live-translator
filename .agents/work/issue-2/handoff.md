# GitHub Issue #2 — Live offline voice translation Mini App (German/English/Vietnamese) powered by TinyASR
- **Type:** Requirement
- **Issue:** #2 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/2)
- **Branch:** `feat/issue-2-live-voice-translation-mini-app`
- **Current Stage:** DEV
- **QA Retry Count:** 0 / 2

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
- **Root Cause / Design Approach:**
- **Files Changed:**
- **Tests Added & Executed:**
- **GitHub PR:**

## QA Verification
- **Verdict:** PENDING
- **AC Verification Notes:**
- **Regression Suite Status:**
- **Failure Details (if FAIL):**

## Context from Intake
- Product form: **Telegram Mini App** (Telegram Web App SDK, initData auth).
- Realtime = **live streaming captions** (partial ASR results while speaking).
- Language pairs v1: de<->en, de<->vi (de<->vi may pivot via en).
- ASR: TinyASR WASM (https://github.com/dkaraush/tinyasr, Apache 2.0, INT4 Zipformer, ~30-38 MB/pack, 75 languages, streaming, word timestamps).
- Translation model required separately — candidates: Bergamot/Marian WASM (Firefox Translations models), Argos Translate, or pivot via English.
- Constraints: no cloud AI APIs; models cached via Cache API/service worker; mic access inside Telegram WebView needs an early spike; end-to-end latency target to be set by BA (suggested <= 2-3 s).
- Note: the repo currently contains only workflow scaffolding — this issue greenfields the app. Stack choice (bundler, framework) is part of Dev/BA design.
