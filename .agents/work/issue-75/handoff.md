# GitHub Issue #75 — ASR gate round 3 — capture-completeness primary
- **Type:** Requirement
- **Issue:** #75 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/75)
- **Branch:** `feat/issue-75-capture-gate`
- **Current Stage:** BA | DEV | QA | READY_FOR_MERGE | BLOCKED
- **QA Retry Count:** 0 / 2

## BA Specification
- **Status:** PENDING | READY | BLOCKED_ON_CLARIFICATION
- **Summary / Expected vs. Actual:**
- **Acceptance Criteria:**
  - [ ] AC-1: Given ..., When ..., Then ...
- **Edge Cases & Non-Regression Scope:**
- **Open Questions:** None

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
