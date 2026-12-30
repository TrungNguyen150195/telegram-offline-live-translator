# iOS Spike: getUserMedia inside Telegram iOS (WKWebView)

Status: **desk spike + manual checklist** (no physical iPhone was available in
the dev environment; the runtime findings below must be confirmed by QA with
the checklist before ship gate on AC-12/AC-13/AC-16).

## Research findings (as also recorded in the BA Resolved Decision 3)

- Telegram iOS renders Mini Apps in **WKWebView**. Since iOS 14.3/WKWebView
  supports `getUserMedia` for microphone capture, and Telegram exposes it to
  Mini App content. The permission prompt is **per-session**: WKWebView does
  not persist mic grants across page loads, so users see the Telegram
  permission dialog on every fresh session. The UI therefore must:
  - expect a prompt on every Start (never cache a "granted" assumption), and
  - treat an immediate `NotAllowedError` as "blocked by user/OS settings"
    (AC-12 re-enable instructions), not as a transient failure.
- **HTTPS is required** (secure context) for getUserMedia; Mini App URLs are
  HTTPS by Telegram policy, and `isSecureContext` is part of feature
  detection (AC-13).
- **Backgrounding**: when the app loses foreground (user switches chats,
  locks the screen), iOS suspends the WebView; WebAudio timers stop and the
  capture track can be interrupted (especially in Low Power Mode or during
  phone calls — AVAudioSession interruptions). The app treats
  `visibilitychange -> hidden` + Telegram `applicationWillResignActive` as a
  deterministic stop/pause trigger (AC-16): capture stops (OS mic indicator
  off), phase becomes `paused`, transcript is preserved, and returning shows
  the "resumed" banner from which the user restarts capture.
- Telegram client version matters: mic support in Mini Apps requires a
  recent client; `MIN_TELEGRAM_VERSION = 7.0` is enforced by feature
  detection (AC-13) pending the QA confirmation below.
- iOS Low Power Mode can throttle/suspend WebAudio; the manual checklist
  includes a Low Power Mode pass.

## Manual test checklist (QA, physical iPhone required)

Pre-req: Telegram iOS installed, bot serves the Mini App over HTTPS.

1. **Mic prompt per session (AC-3/AC-12)**
   - Open Mini App from a chat -> tap Start -> Telegram permission prompt
     appears -> Allow -> recording indicator appears, captions stream.
   - Kill and reopen the Mini App -> tap Start -> prompt appears AGAIN
     (per-session) -> Allow -> works.
2. **Permission denied path (AC-12)**
   - Deny the prompt -> explicit error state with re-enable instructions
     (iOS Settings > Telegram > Microphone, and in-app re-prompt guidance).
   - App must remain navigable (selector, storage panel visible), no crash,
     no phantom "recording" indicator.
   - Deny at OS level (Settings > Telegram > Microphone off) -> Start ->
     same explicit state.
3. **Backgrounding mid-recording (AC-16)**
   - Start recording, switch to another chat -> OS mic indicator turns OFF,
     phase shows paused/resumed banner on return, transcript preserved,
     no duplicated/interleaved captions.
   - Lock screen mid-recording -> same expected behavior.
4. **Low Power Mode**: enable Low Power Mode, record 60 s -> captions keep
   flowing or app degrades explicitly (no frozen partial caption).
5. **Feature detection (AC-13)**: on an old Telegram iOS version (< 7.0),
   app shows the unsupported-client screen listing supported clients.
6. **Latency (AC-11)**: scripted speech ("zero one two three …") -> partial
   caption <= 1.0 s behind speech; segment end -> translated caption
   p50 <= 2.5 s, p95 <= 4 s; record numbers in the handoff.
7. **Network log audit (AC-14)**: with models cached and airplane mode ON
   (shell already loaded), start a session -> no outbound requests other
   than local asset failures surfaced via the offline banner.

## Browser-based integration path for automated tests

- The pipeline is mockable end-to-end: `MicCapture` deps inject
  `getUserMedia` + AudioContext; ASR/MT engines sit behind interfaces, and
  the CI suite (`npm test`) exercises the full caption state machine
  headless in Node with `MockAsrEngine` — no mic, no WASM, no downloads.
- For browser-level automation (QA follow-up), run Playwright with
  `--use-fake-ui-for-media-stream --use-fake-device-for-media-stream`
  (Chromium fake mic) against `npm run dev`, overriding the engines via
  the same interfaces. Safari/WebKit supports fake media on WebKit builds;
  WKWebView-specific behavior still needs the manual checklist on a device.
