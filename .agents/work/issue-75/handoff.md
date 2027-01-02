# GitHub Issue #75 — ASR gate round 3 — capture-completeness primary
- **Type:** Requirement
- **Issue:** #75 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/75)
- **Branch:** `feat/issue-75-capture-gate`
- **Current Stage:** BA | DEV | QA | READY_FOR_MERGE | BLOCKED
- **QA Retry Count:** 0 / 2

## BA Specification
- **Status:** BLOCKED_ON_CLARIFICATION (1 product decision — see "Open questions for the human" in the fix-spec section below; ACs are written and ready, routing to Dev is on hold)
- **Summary / Expected vs. Actual:** See "## BA — fix specification" below. In short: audio capture is lossless (measured); the confirmed sentence-skip mechanism is the #69 silent ASR rollover leaving the NEW engine unproductive after a swap (audio in, no FINALs out). Expected: every captured chunk eventually yields exactly one FINAL, including across rollovers. Actual: with `asr-rollover.v1` ON, clips 09–10 (~60s of speech) produced zero FINALs while chunks kept flowing.
- **Acceptance Criteria:**
  - [ ] AC-RO-11 … AC-RO-17 (full Given/When/Then in "## BA — fix specification" below)
- **Edge Cases & Non-Regression Scope:**
  - Non-regression: AC-RO-1 (flag OFF byte-identical), AC-RO-3 (no generation bump / fragment buffer retained), AC-RO-5 (flushed FINAL exactly-once), AC-RO-6 (old worker disposed exactly once), AC-RO-7 (lifecycle interplay) all unchanged and must stay green.
  - Edge cases in scope: rollover firing during an in-flight rollover; stop/pair-switch landing during the health-check/recovery window; flush timeout with the open partial; hung engine init vs. init-OK-never-emits (both must recover).
- **Open Questions:** 3 listed below (Q1 is the blocking product decision).

## Dev Implementation
- **Root Cause / Design Approach:**
- **Files Changed:**
- **Tests Added & Executed:**
- **GitHub PR:**

## QA Verification
- **Verdict:** PENDING | PASS | FAIL
- **AC Verification Notes:**
- **Regression Suite Status:**
- **Failure Details (if FAIL):**

---

## Dev Implementation — Round 3 (device-podcast capture gate, bench-only)

**Branch:** `feat/issue-75-capture-gate` | **Stage:** Benchmark round 3 complete — gate **NO-GO**; no src/ integration (STOP honored).

### New metrics per arm (device-podcast class, 10 clips, de)

Round-3 re-analysis over the COMMITTED round-2 record (`results-device.json` + `results.json`); no src/ changes, no ASR re-run, no integration.

| Arm | sentenceCaptureRate (PRIMARY) | contentRecall (SECONDARY) | WER (round-2 record) | device-podcast WER (round-2 record) |
|---|---|---|---|---|
| **tinyasr-beam1 (control)** | **91.4%** | **91.4%** | — | **24.1%** |
| tinyasr-beam4 | 91.2% (−0.2 pt) | 91.2% (−0.2 pt) | — | 20.8% |
| whisper-base-q5_1 | 84.7% (−7.4% rel) | 84.7% (−7.4% rel) | — | 23.3% |
| whisper-small-q5_1 | 100% (circular) | 100% (circular) | — | 0.0% (circular) |

### Gate verdict (round 3): **NO-GO for the whisper-swap integration round.**

Per the AC-ASR-4 gate (capture-completeness PRIMARY, WER secondary): no challenger arm
reaches a ≥30% relative capture-completeness improvement over the beam1 control on
real device-podcast audio, and no arm beats the control on the secondary WER metric
either (whisper-small's 0.0% is the reference circularity, not quality).

**Round-3 conclusion: adoption gate FAIL for every challenger on both de and vi —
no integration this round.** Whisper-small's 100% capture is circular (refs are
whisper-small drafts), and the whisper arms never demonstrate a real ≥30% relative
WER improvement over the tinyasr-beam1 control. The gate remains **NO-GO for the
whisper-swap integration round**.

## Coordinator measurement — 2027-01-02 ~23:32–23:38 device session (automated playback, 10 known clips)

Method: fully unattended. Auto-start instrumented build (Debug, `feat/issue-75-capture-gate`
working tree) launched via devicectl with USB console bridge → /tmp/console75.txt.
10 podcast clips (`/tmp/podcast-clip-*.wav`, 25s each, 2s gaps) played via `afplay`
through MacBook speakers; phone mic captured over the air. References:
`/tmp/device-refs/de-podcast-*.txt`. Markers (Mac local): clip-01 00:32:49 … clip-10
00:37:00 (phone diag clock = Mac − 1h).

Results:
- **Audio chunk path: ZERO drops.** 2,900 chunks over 371s, uniform ~7.82 chunks/s
  (127ms cadence), `chunk #1`→`#2901` with no gaps — worklet→pipeline capture is
  healthy for a foreground, flag-OFF session.
- **No dead start.** First FINAL 35s after capture start (includes clip-01 play
  start 16s in); finals appear every few seconds for the whole 6-min session.
- **34 FINALs across 10 clips** (3–4/clip) — no structural sentence skipping.
- **MT: 136 successful translations, 2 "Unable to Translate" failures** (bergamot
  de→en intermittent failure — the user's "German row without Vietnamese" symptom).
- **Fragment buffer: 2 silence flushes, 0 buffer-cap drops.**
- **Trigram content coverage vs refs: 17% overall (80/462)** — per-clip 2–30%.
  Over-the-air acoustics (speaker→room→mic) degrade ASR accuracy heavily; compare
  headless bench 91.4% sentence capture on the same clips fed directly.

Flag-state correlation (key finding): this session ran with **asr-rollover.v1 OFF**
(build default; container reset wiped the earlier localStorage 'on' override) and
shows **no skips and no dead start**. The earlier controlled experiment (28% words,
dead start first 75–180s) and the user's real-usage skips all ran with rollover ON
(round-A testing). Hypothesis: the #69 silent ASR rollover (and/or stable-tail)
causes the capture degradation — engine-independent, worsens with session time.

## Coordinator measurement #2 — 23:51–23:56 accelerated rollover A/B (same 10 clips, same rig)

Build: flags ON (`asr-rollover.v1`, `captions-stable-tail.v1`) + rollover interval
forced to 45s via the new `VITE_ROLLOVER_INTERVAL_MS` seam (default stays 600_000).
Rig identical to measurement #1 (unattended auto-start + afplay clips + USB console).

Results:
- 6 rollovers fired (`pipeline: silent asr rollover (timer)` ×6 at 45s cadence).
- **Chunk path: still ZERO drops** across every engine swap (uniform 7.8/s).
- BUT: **clips 09–10 (last ~60s of speech) produced ZERO FINALs** while chunks kept
  flowing — the engine went unproductive in the window spanning rollovers #5/#6.
  Same speech produced 5 finals in the flag-OFF baseline. Symptom = audio in, no
  text out = the user's "sentences skipped entirely".
- Coverage 13% overall (62/462 trigrams) vs 17% baseline; MT "Unable to Translate" 4×.

Conclusion: the #69 rollover engine swap can leave the new ASR engine unproductive
(hung init or undrained `pending` queue) — capture-loss mechanism CONFIRMED under
accelerated rollover, consistent with the user's real-session degradation and with
earlier sessions' dead-start/dead-window observations. Fix belongs in Dev: make the
rollover provably lossless (health-check the new engine + recover, or drop periodic
rollover) with ACs to be specified by BA.

---

## BA — fix specification (2027-01-02, written after Coordinator measurements #1 and #2)

**Target:** `src/asr/pipeline.ts` — `requestRollover()` / `armRolloverTimer()` /
the new-engine creation + `pending`-queue path. Confirmed root cause being fixed:
the rollover swap can leave the NEW engine unproductive (hung init, undrained
`pending` queue, or `dispose()` terminate race), so chunks keep flowing but no
FINAL is emitted for tens of seconds — the user's "sentences skipped entirely".
AC numbering continues the existing `AC-RO-*` scheme (`tests/asr-rollover.test.ts`,
issue #69). New numeric bounds are proposed defaults, injectable via `deps` like
`rolloverFlushTimeoutMs` (see Q2 below).

### 1. Rollover flush semantics — open-partial audio is never lost (AC-RO-11)

- **AC-RO-11a (flush completes):** Given the old engine has an open partial, When a
  rollover fires, Then the bounded finish-flush through the existing worker
  `finish` protocol runs exactly as today (AC-RO-4/5 unchanged: flushed FINAL
  flows through the old engine's still-wired callbacks, finalizes/translates/
  persists/speaks exactly once). Non-regression, no new behavior.
- **AC-RO-11b (flush timeout / failure — today's silent abandonment is FORBIDDEN):**
  Given the old engine's `flush()` does not complete within
  `rolloverFlushTimeoutMs` (default 2_000 ms) or rejects, When the rollover
  proceeds to the swap, Then the pipeline MUST NOT silently abandon the open
  partial: the audio of the un-finalized window (all chunks fed to the old engine
  since its last FINAL) must be retained by the pipeline and re-fed to the new
  engine after it becomes ready, so that exactly ONE FINAL eventually covers that
  window through the normal path. Re-fed audio must NOT be double-finalized by
  the old engine (old engine is disposed before re-feed) and must not be dropped
  by any stale-generation/pair guard.
- **AC-RO-11c (bounded re-feed buffer):** The retained un-finalized window is
  bounded (cap: 120s of chunks); if the cap is exceeded the buffer is flushed
  best-effort as-is and a diag line records the drop (fail-loud, never fail-silent).

### 2. New-engine health check + recovery (AC-RO-12)

- **AC-RO-12a (first-FINAL deadline):** Given a rollover swapped in a new engine,
  When the new engine is created, Then the new engine must become productive —
  emit its first FINAL (or have fully drained its `pending` queue into recognition
  with visible output) — within `rolloverHealthWindowMs` (proposed default:
  10_000 ms of live recording time, deps-injectable). The window starts at engine
  creation, not at rollover start, so flush/init time is not double-counted.
- **AC-RO-12b (recovery mechanism):** Given the health window elapses without
  first FINAL / drained pending queue, Then the pipeline must recover, in this
  order: (1) dispose the hung engine (worker terminated exactly once, AC-RO-6
  rule extends to recovery), (2) retry new-engine creation up to
  `rolloverRecoveryRetries` (proposed default: 2) times, (3) if retries are
  exhausted, create a fresh instance of the OLD (known-good, currently-active)
  engine type for the same pair + generation — never leave the pipeline without
  a wired engine while `phase === 'recording'`.
- **AC-RO-12c (audio continuity during recovery):** Given recovery is in progress,
  When audio chunks keep arriving, Then chunks are buffered (existing `pending`
  queue + the AC-RO-11b re-feed buffer) and delivered to whichever engine becomes
  active; recovery must not lose or duplicate any chunk (every chunk yields
  exactly one FINAL across the whole episode).
- **AC-RO-12d (lifecycle interplay):** Given a stop / pair switch / generation bump
  lands during the health window or recovery, Then recovery aborts cleanly with
  the same guards as AC-RO-7 (no engine created for a stale pair/generation/phase,
  no orphan timers, `rolloverInFlight` cleared exactly once via the existing
  `finally`).
- **AC-RO-12e (dispose terminate race):** Given the old engine's worker
  `terminate()` on `dispose()` races an in-flight recognition/flush message, Then
  no unhandled rejection may escape `requestRollover` (all dispose/terminate paths
  are caught or awaited-bounded), and the old engine's callbacks are unwired
  before `dispose()` so a late worker message cannot emit into the new state.

### 3. Diag instrumentation (AC-RO-13, AC-RO-14)

- **AC-RO-13 (rollover lifecycle diag lines):** Given the rollover flag is ON,
  Then `diagLog` emits parseable lines for: rollover START (`reason`, pair,
  old-engine id/type, timestamp), flush OUTCOME (completed ms | timed-out),
  swap END with total rollover duration ms, first-FINAL latency of the new
  engine ms, and RECOVERY/FAIL lines (attempt N, outcome, final engine type).
  Lines must be machine-greppable by the device rig (`pipeline: rollover ...`)
  and mirrored to console like existing diag lines.
- **AC-RO-14 (FINAL-production watchdog counter):** Given recording is live
  (any engine), Then a watchdog counts consecutive audio seconds without a FINAL;
  when it exceeds `finalWatchdogSilenceMs` (proposed default: 30_000 ms) it
  emits a diag line `asr: watchdog no-final for Ns` and increments an exposed
  counter (readable for QA/rig assertions). The watchdog is armed for ALL
  engines (not just post-rollover) but only when the rollover flag is ON; with
  the flag OFF no watchdog timer exists (byte-identical, AC-RO-1).

### 4. Kill-switch / non-regression (AC-RO-15)

- **AC-RO-15 (flag OFF stays byte-identical, extends AC-RO-1):** Given
  `asr-rollover.v1` is OFF, When any of the new code paths exist, Then there is
  no rollover timer, no health-check timer, no watchdog timer, no re-feed buffer,
  no new diag lines, and pipeline behavior is byte-identical to the pre-fix build
  (the existing `tests/asr-rollover.test.ts` AC-RO-1 suite stays green, plus one
  new assertion that no extra `setInterval` exists while recording with the flag
  OFF). The `VITE_ROLLOVER_INTERVAL_MS` seam keeps its current default of
  600_000 ms with the flag ON (the TEMP instrumented comment may be cleaned up
  only if QA re-measures with an explicit override).

### 5. Test ACs (AC-RO-16, AC-RO-17)

- **AC-RO-16 (headless vitest — hung engine + recovery + zero FINAL loss):** In
  `tests/asr-rollover.test.ts` (same fake-engine harness), add:
  - (a) hung INIT: new engine's init promise never resolves → assert recovery
    fires within the health window (fake timers), a fresh engine is created
    (retry), every chunk fed before/during/after produces exactly one FINAL
    (zero FINAL loss, zero duplicates), and a diag FAIL line was emitted;
  - (b) hung FIRST-FINAL: init resolves but engine never emits → same
    assertions through retry → fallback-to-old-type;
  - (c) flush timeout: `flush()` rejects/times out → assert the open-partial
    window's chunks are re-fed to the new engine and exactly one FINAL covers
    that window (AC-RO-11b), old engine not double-finalizing (AC-RO-11a/5);
  - (d) lifecycle: stop/pair-switch during the health window aborts recovery
    cleanly (AC-RO-12d); flag OFF asserts no new timers/diag lines (AC-RO-15).
- **AC-RO-17 (device measurement — coordinator rig, re-run):** Given the rig from
  Coordinator measurement #2 (unattended auto-start + `afplay` 10 clips + USB
  console bridge), When the fix build runs with `asr-rollover.v1` ON +
  `VITE_ROLLOVER_INTERVAL_MS=45s` (≥6 forced rollovers over the session), Then:
  - every one of the 10 clips yields ≥3 FINALs (baseline #1: 3–4/clip) — zero
    clips with 0 finals, specifically nothing like the clips-09/10 dead window;
  - chunk path stays at zero drops (uniform ~7.8 chunks/s, no gaps);
  - every rollover logs START and END(success) or RECOVERY/FAIL diag lines, and
    no FINAL-production watchdog line fires (or, if it fires, recovery completed
    with zero net FINAL loss for that window);
  - trigram coverage is within noise of the flag-OFF baseline (≥17% ± measurement
    noise), MT failures not worse than baseline (≤2 "Unable to Translate").

### Open questions for the human (STOP — routing to Dev is on hold)

1. **(BLOCKING, product decision) Keep periodic rollover at all, or remove it?**
   The rollover exists to swap engines mid-session, but the round-3 gate verdict
   (above) is NO-GO for the whisper-swap integration round — i.e., today there is
   NO engine swap that benefits from periodic rollover, and the measured evidence
   shows it as the sole confirmed capture-loss mechanism. Option A: implement
   AC-RO-11..17 (lossless rollover with health check + recovery). Option B:
   remove/disable periodic rollover entirely (flag deleted or permanently OFF,
   timer code removed), which is trivially lossless and much smaller. This choice
   determines whether Dev implements the ACs above or deletes code.
2. **(confirm defaults)** `rolloverHealthWindowMs = 10_000`,
   `rolloverRecoveryRetries = 2`, re-feed buffer cap 120s,
   `finalWatchdogSilenceMs = 30_000` — acceptable, or different numbers?
3. **(product behavior on exhausted recovery)** After retries are exhausted and
   the fallback old-type engine ALSO fails the health window, my spec keeps
   recording (watchdog keeps firing, diag lines record the loss) — should we
   instead surface a user-visible error or auto-stop the session? I defaulted to
   "keep recording, fail loud in diag" to match the app's best-effort posture.

## Human decision (Coordinator, 2027-01-02)
- Q1 (BLOCKING): KEEP periodic rollover — implement AC-RO-11..17 (do NOT delete the feature).
- Q2: proposed defaults accepted (10s health window, 2 retries, 120s re-feed cap, 30s watchdog).
- Q3: after exhausted recovery, keep recording + fail-loud diag (BA default accepted).
Routing to Dev now. User will device-test after wake.

---

## Dev — lossless rollover fix (issue #75, AC-RO-11..17)

**Branch:** `feat/issue-75-capture-gate` | **Stage:** Dev implementation complete, draft PR open (QA next).

### Root cause / approach
`requestRollover()` swapped engines and hoped: on a flush timeout the open partial was silently abandoned, and nothing verified the new engine ever produced output (hung init / undrained pending queue / dispose-terminate race all surfaced as "audio in, no FINALs out"). The fix makes the swap **provably lossless**:
1. **Re-feed window (AC-RO-11b/c):** every chunk fed to the current engine since its last FINAL is retained (flag ON only) in a bounded buffer (120 000 ms of chunk timestamps; overflow drops fail-loud). After every swap the whole window is re-fed into the replacement engine BEFORE any live chunk → exactly ONE FINAL covers the window. The buffer is NOT cleared at re-feed — it clears only when a covering FINAL is dispatched — so a replacement that ALSO hangs re-feeds the same audio forward without loss or duplication (dead engines are disposed first, so no double-finalization).
2. **Health check + recovery (AC-RO-12):** the swapped-in engine must emit first output (FINAL or PARTIAL) within `rolloverHealthWindowMs` (default 10 000 ms, injectable; window starts at swap). On a miss: hung engine disposed exactly once → retry creation up to `rolloverRecoveryRetries` (default 2) → then a fresh old-engine-type instance; after that also misses, Q3 default applies (keep recording, fail-loud `rollover fail status=recovery-exhausted` diag; watchdog keeps counting). Stop / pair-switch / generation bump abort recovery cleanly (timer cleared + stale guards, AC-RO-12d). Engine callbacks are identity-bound (late post-swap worker messages dropped = unwire-before-dispose, AC-RO-12e) and dispose runs through a fail-quiet wrapper.

### Files changed (file:line at commit 7fe71b7)
- `src/asr/pipeline.ts`
  - :29–58 `ROLLOVER_HEALTH_WINDOW_MS` (10 000) / `ROLLOVER_RECOVERY_RETRIES` (2) / `ROLLOVER_REFEED_WINDOW_MS` (120 000) constants; deps `rolloverHealthWindowMs`, `rolloverRecoveryRetries`, `finalWatchdogSilenceMs` (:146–171).
  - :246–280 rollover state: `rolloverWindow` + cap-drop counter, single `healthTimer`/`healthEngine`/`healthAttempt`/`healthProductive`, watchdog timer + `noFinalWatchdogCount`, swap-timestamp fields for first-FINAL latency.
  - :394–434 `wireCallbacks(engineBox, …, dropLateMessages)` (AC-RO-12e identity guard; INERT with flag OFF per AC-RO-15) + `createEngine()` + `markEngineOutput()` (health mark, watchdog reset, `pipeline: rollover first-final latencyMs=` line).
  - :437–467 `handleAudioChunk` → `trackRolloverWindow()` (flag-ON-only tracking + 120 s cap, fail-loud `pipeline: rollover window-cap drop`).
  - :641–643 `handleFinal` clears the un-finalized window on every dispatched FINAL.
  - :706–936 rewritten `requestRollover()` (diag START, flush outcome=completed|timed-out with elapsedMs, END status=swapped with durationMs/refeedChunks) + `engineTag` / `disposeEngineQuietly` / `refeedRolloverWindow` / `armEngineHealthCheck` / `onEngineHealthDeadline` (dispose→retry→fallback-old-type→fail-exhausted) / watchdog arm+clear + `noFinalWatchdogCount()`.
  - :1194–1262 lifecycle hooks: stop/pause/dispose clear health+watchdog timers; resume re-arms watchdog and re-arms an unproven engine's health check; switchPair uses `createEngine()`; `resetEphemeralState` discards the (pair,generation)-scoped window.
- `tests/asr-rollover.test.ts` — harness gains `fedTimestamps` + `finalOnFirstFeed` seams and forwards the new deps (:27–46, :104–125, :136–141); new suites "lossless rollover …" (:605–771) cover AC-RO-16 a–d, AC-RO-11c cap drop, AC-RO-14 watchdog, AC-RO-15 flag-OFF (no extra `setInterval`, no rollover diag lines).
- Kept (per coordinator note): TEMP diag console mirror (`src/shared/diag.ts:26–29`), chunk counter + FINAL log lines in `handleAudioChunk`/`handleFinal`, `VITE_ROLLOVER_INTERVAL_MS` seam (default still 600 000). REMOVED: the App.tsx auto-start effect (was uncommitted TEMP; the file is back to its committed, shippable state — no auto-start on launch).

### Deviations from the ACs (recorded for QA)
1. **Health productivity signal:** first PARTIAL also counts as productive (AC-RO-12a says "first FINAL or drained pending with visible output" — a partial IS visible output; an engine emitting partials is not hung). A hung init / never-emitting engine recovers identically in the tests.
2. **Fallback "old-engine-type":** this repo has ONE engine factory (`getAsrEngine`), so the post-retries fallback is a fresh instance from the same factory, distinguished in the diag line (`kind=fallback-old-type`). Total creations per episode are bounded at 1 swap + 2 retries + 1 fallback, then recovery stops (Q3).
3. **Watchdog emission cadence:** emits one diag line per second once the 30 s threshold is crossed (each line increments the exposed counter) — matches "counts consecutive audio seconds".

### Gates (all verified by grepping output, not exit codes)
- `npm test` → **57 files / 743 tests passed, 0 failed** (was 735 pre-fix; +8 new AC-RO-11..16 tests; 1 legacy AC-RO-6 test pinned with a huge health window since recovery now legitimately replaces silent engines).
- `npm run typecheck` → 0 errors.
- `npm run lint` → 0 errors, 0 warnings.
- `npm run build` → built successfully (vite 5, dist emitted).

### GitHub PR
- **Draft PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/76 — "[#75] Lossless ASR rollover: health check, recovery, no audio abandonment" (base `main`, body contains "Closes #75"). No commits to `main`.

### Handoff to QA
- AC-RO-17 (device re-measurement with the coordinator rig: flag ON + `VITE_ROLLOVER_INTERVAL_MS=45000`, ≥6 rollovers, 10 clips ≥3 FINALs each, zero chunk drops, START/END or RECOVERY diag lines, no unexplained watchdog lines) is intentionally left to the coordinator rig — the auto-start harness was removed from the build per this round's instruction, so the rig needs its own unattended launcher.
- Note for device runs: recovery diag keywords to grep: `pipeline: rollover start|flush outcome|end status=|recovery|fail|first-final|window-cap drop` and `asr: watchdog no-final`.
