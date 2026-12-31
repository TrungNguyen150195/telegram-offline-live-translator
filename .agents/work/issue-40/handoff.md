# GitHub Issue #40 — Standalone iOS app: install natively on iPhone via Capacitor
- **Type:** Requirement
- **Issue:** #40 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/40)
- **Branch:** `feat/issue-40-ios-native-shell`
- **Current Stage:** QA
- **QA Retry Count:** 0 / 2

## BA Specification
- **Status:** READY
- **Summary / Expected vs. Actual:** The app currently only runs as a Telegram Mini App in a WebView. Expected: a real, installable iOS app launched directly from the iPhone home screen. Actual: no native target exists.
- **Acceptance Criteria:**
  - [ ] AC-1: Given the repo, When `npm run ios:sync` runs, Then the web app builds and syncs into `ios/App/App/public`.
  - [ ] AC-2: Given Xcode + a physical iPhone, When the App target runs, Then the app installs with a home-screen icon ("Live Translator").
  - [ ] AC-3: Given the app launches standalone (no Telegram), Then it boots to the ready/translation UI (existing demo-mode path, no server auth).
  - [ ] AC-4: Given a Start tap in the native shell, Then the iOS mic permission prompt appears (once, per app) and capture works.
  - [ ] AC-5: Given offline model download, Then manifest fetch + Cache API install works inside the native WebView.
- **Edge Cases & Non-Regression Scope:** Telegram Mini App path unchanged (initData validation still applies when launched from Telegram). Backgrounding/pause behavior relies on visibilitychange, which WKWebView fires — QA to confirm.
- **Open Questions:** None

## Dev Implementation
- **Root Cause / Design Approach:** Wrap the existing web app in a Capacitor native shell; no rewrite. Reuse the app's existing demo-mode boot (no initData -> skip server auth -> ready screen).
- **Files Changed:** `package.json` (+capacitor deps, `ios:sync`, `ios:open`), `capacitor.config.ts` (new), `ios/` (new native project), `ios/App/App/Info.plist` (mic usage description, local networking, display name "Live Translator"), `.gitignore` (generated iOS web assets).
- **Tests Added & Executed:** `npm test` / typecheck / lint run in CI on the PR; native build is a manual device step (Xcode required).
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/41

## QA Verification
- **Verdict:** PENDING
- **Note:** AC-2 requires physical iPhone + Xcode, which is not yet installed on this Mac — device verification is on the human user; QA covers CI-verifiable criteria (AC-1, AC-3 logic, non-regression of Mini App path).
- **AC Verification Notes:**
- **Regression Suite Status:**
- **Failure Details (if FAIL):**
