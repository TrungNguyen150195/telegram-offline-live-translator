# GitHub Issue #40 — Standalone iOS app: install natively on iPhone via Capacitor
- **Type:** Requirement
- **Issue:** #40 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/40)
- **Branch:** `feat/issue-40-ios-native-shell`
- **Current Stage:** READY_FOR_MERGE
- **QA Retry Count:** 0 / 2

## BA Specification
- **Status:** READY
- **Summary / Expected vs. Actual:** The app only ran as a Telegram Mini App in a WebView. Expected: a real, installable iOS app launched directly from the iPhone home screen. Actual: no native target existed.
- **Acceptance Criteria:**
  - [x] AC-1: `npm run ios:sync` builds the web app and syncs into `ios/App/App/public`.
  - [x] AC-2: Xcode + physical iPhone (14 Pro Max) run installs the app with a home-screen icon ("Live Translator").
  - [x] AC-3: Standalone launch (no Telegram) boots to the ready/translation UI (existing demo-mode path).
  - [x] AC-4: Mic capture works in the native shell (permission prompt per app).
  - [x] AC-5: Offline model download + Cache API install works inside the native WebView (103.4 MB cached on device).
- **Edge Cases & Non-Regression Scope:** Telegram Mini App path unchanged. Full vitest suite 366/366 PASS.
- **Open Questions:** None

## Dev Implementation
- **Root Cause / Design Approach:** Capacitor native shell around the existing Preact app; no rewrite. Reuses demo-mode boot outside Telegram.
- **Files Changed:** `package.json` (+@capacitor/* v8, `ios:sync`, `ios:open`), `capacitor.config.ts`, `ios/` native project, `ios/App/App/Info.plist` (mic usage description, local networking, display name), `.gitignore`, `src/shared/assetUrl.ts`, `src/app/App.tsx`, `src/app/selfTest.ts` (QA harness), `src/speech/tts.ts` (hint copy), `tests/asset-url.test.ts`.
- **Bugs found & fixed during device QA:**
  1. Capacitor 9.2.1 pinned a non-existent capacitor-swift-pm 9.x tag → SPM resolution failed; pinned Capacitor ^8.7.2.
  2. assetUrl handed relative './...' URLs to Web Workers → resolved against the worker dir in worker scope → 'Load failed' in production builds; now absolutized against document.baseURI.
  3. Neural (piper) voice in the native shell spiked WebContent memory past the jetsam budget → process killed, session reset; neural voice suppressed when Capacitor.isNativePlatform().
  4. Boot-time speechSynthesis.getVoices() hung WKWebView → reload loop; voice probe now gesture-gated (engine badge 5× tap).
  5. No-voice hint lacked an iOS path (incl. iOS 26 'Read & Speak' naming); copy updated.
- **Tests Added & Executed:** `tests/asset-url.test.ts`; full suite 366/366 PASS; typecheck clean; xcodebuild device build SUCCEEDED.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/41

## QA Verification
- **Verdict:** PASS
- **AC Verification Notes:** Verified on physical iPhone 14 Pro Max (iOS 26.3): install via Xcode/free Apple ID, standalone boot to ready screen, real engine badge, live de->vi ASR+MT session with Vietnamese captions rendered, TTS via installed system voice confirmed working by the user, mic permission flow OK.
- **Regression Suite Status:** 366/366 vitest PASS in CI.
- **Failure Details (if FAIL):** n/a — earlier device findings were fixed and re-verified (see Dev notes).
