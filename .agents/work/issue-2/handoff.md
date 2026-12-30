# GitHub Issue #2 — Live offline voice translation Mini App (German/English/Vietnamese) powered by TinyASR
- **Type:** Requirement
- **Issue:** #2 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/2)
- **Branch:** `feat/issue-2-live-voice-translation-mini-app`
- **Current Stage:** BA
- **QA Retry Count:** 0 / 2

## BA Specification
- **Status:** PENDING
- **Summary / Expected vs. Actual:**
- **Acceptance Criteria:**
  - [ ] AC-1: (to be defined by BA)
- **Edge Cases & Non-Regression Scope:**
- **Open Questions:** None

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
