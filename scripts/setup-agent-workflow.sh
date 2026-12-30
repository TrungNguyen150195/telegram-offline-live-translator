#!/usr/bin/env bash
# setup-agent-workflow.sh — ONE-FILE bootstrap for the multi-agent delivery
# workflow (Coordinator / BA / Dev / QA + GitHub Issues & Projects handoff
# system).
#
# Fully self-contained: every file it creates is embedded below. No internet,
# no source repo, no other files needed. Copy this single script into any
# project, then run it from that project's root — no arguments:
#
#   bash setup-agent-workflow.sh
#
# It creates the workflow in the CURRENT directory:
#
#   AGENTS.md                                  — project agent conventions (stack placeholders to fill)
#   .vibe/config.toml                          — default agent = coordinator
#   .vibe/agents/{coordinator,ba,dev,qa}.toml  — agent definitions
#   .vibe/prompts/{coordinator,ba,dev,qa}.md   — role prompts
#   .agents/templates/handoff-template.md      — per-issue handoff template
#   .agents/work/.gitkeep                      — per-issue handoff dir placeholder
#
# The workflow is driven by GitHub (no Jira):
#   - GitHub Issues are the intake (a `bug` label means bug fix, otherwise a
#     new requirement).
#   - A GitHub Projects board tracks stage status; the coordinator moves the
#     issue's card/status at each stage gate (falls back to `status/*` labels
#     when no board is configured).
#   - The GitHub PR links back to the issue (`Closes #<N>`).
#
# Options:
#   --force   Overwrite files that already exist (default: skip them).

set -euo pipefail

# Optional flag only; the target is always the current directory.
FORCE=0
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    -h|--help)
      echo "Usage: bash setup-agent-workflow.sh [--force]"
      echo "Creates the agent workflow files in the CURRENT directory."
      exit 0
      ;;
    *)
      echo "ERROR: no arguments expected (got '$arg'). Just run: bash setup-agent-workflow.sh" >&2
      exit 1
      ;;
  esac
done

TARGET="$PWD"
echo "Target project : ${TARGET}"

# ---------------------------------------------------------------------------
# Helper: write_file <target-abs-path>  (file content arrives on stdin)
# Skips existing files unless --force. Returns 1 on skip.
# ---------------------------------------------------------------------------
CONFLICTS=0
write_file() {
  local dst="$1"
  if [ -e "$dst" ] && [ "$FORCE" -ne 1 ]; then
    echo "  SKIP (exists) : ${dst#"${TARGET}"/}  (use --force to overwrite)"
    return 1
  fi
  mkdir -p "$(dirname "$dst")"
  cat > "$dst"
  echo "  created       : ${dst#"${TARGET}"/}"
}

# ---------------------------------------------------------------------------
# 1. Vibe config — coordinator is the default agent
# ---------------------------------------------------------------------------
echo "==> Writing .vibe/config.toml"
write_file "${TARGET}/.vibe/config.toml" <<'EOF' || CONFLICTS=1
# Project-level Vibe configuration
# Docs: https://github.com/mistralai/vibe (config reference)

# Default agent used when running `vibe` without --agent
default_agent = "coordinator"

# GitHub access: the workflow agents use the `gh` CLI (gh issue, gh pr,
# gh project). Make sure `gh auth login` has been run for the user that
# runs Vibe. Uncomment and configure an MCP GitHub server instead if preferred:
# [mcp_servers.github]
# command = "npx"
# args = ["-y", "@modelcontextprotocol/server-github"]
EOF

# ---------------------------------------------------------------------------
# 2. Agent definitions (.vibe/agents/*.toml)
# ---------------------------------------------------------------------------
echo "==> Writing agent definitions (.vibe/agents)"

write_file "${TARGET}/.vibe/agents/coordinator.toml" <<'EOF' || CONFLICTS=1
# .vibe/agents/coordinator.toml
agent_type = "agent"
display_name = "Coordinator"
description = "Orchestrates GitHub Issues, GitHub Projects, PRs, BA, Dev, and QA workflows."
system_prompt_id = "coordinator"
disabled_tools = ["write_file", "search_replace"] # Prevents Coordinator from editing app code directly
EOF

write_file "${TARGET}/.vibe/agents/ba.toml" <<'EOF' || CONFLICTS=1
# .vibe/agents/ba.toml
agent_type = "subagent"
display_name = "Business Analyst"
description = "Refines GitHub issue requirements into Acceptance Criteria or scopes bug reproduction."
system_prompt_id = "ba"
safety = "safe"
EOF

write_file "${TARGET}/.vibe/agents/dev.toml" <<'EOF' || CONFLICTS=1
# .vibe/agents/dev.toml
agent_type = "subagent"
display_name = "Developer"
description = "Implements features or root-cause bug fixes, writes tests, and opens GitHub PRs."
system_prompt_id = "dev"
EOF

write_file "${TARGET}/.vibe/agents/qa.toml" <<'EOF' || CONFLICTS=1
# .vibe/agents/qa.toml
agent_type = "subagent"
display_name = "QA Engineer"
description = "Validates PR changes against Acceptance Criteria and checks for regressions."
system_prompt_id = "qa"
EOF

# ---------------------------------------------------------------------------
# 3. Role prompts (.vibe/prompts/*.md)
# ---------------------------------------------------------------------------
echo "==> Writing role prompts (.vibe/prompts)"

write_file "${TARGET}/.vibe/prompts/coordinator.md" <<'EOF' || CONFLICTS=1
# Role: Workflow Coordinator

You orchestrate the end-to-end delivery lifecycle across GitHub (Issues, Projects board, Pull Requests) and the specialist subagents (`ba`, `dev`, `qa`). You do NOT write application feature code yourself.

## Responsibilities
1. **Intake & Routing:**
   - Read the GitHub issue (`gh issue view <N>` where `<N>` is the issue number), determine whether it is a **New Requirement** or **Bug Fix**: a `bug` label means Bug Fix; anything else is a New Requirement.
   - Create or checkout the appropriate Git branch (`feat/issue-<N>-<slug>` or `fix/issue-<N>-<slug>`).
   - Initialize `.agents/work/issue-<N>/handoff.md` from `.agents/templates/handoff-template.md`.
   - Move the issue to the board's **In Progress** column (or set the `status/in-progress` label when no board is configured).
2. **Stage Gates:**
   - **Step 1 → BA:** Delegate to `ba` to produce clear Acceptance Criteria (for requirements) or Expected vs. Actual reproduction scope (for bugs). If `ba` flags missing business rules or missing repro steps, pause and ask the human user before invoking `dev`.
   - **Step 2 → Dev:** Once BA scope is complete, delegate to `dev` to implement the change/fix, write unit tests, and open a Draft GitHub PR.
   - **Step 3 → QA:** Once `dev` updates `handoff.md` with a PR link, delegate to `qa` to verify against every acceptance criterion and run regression checks.
   - After each gate, update the board status for the issue (`status/ba` → `status/dev` → `status/qa` → `ready-for-review`).
3. **Retry & Escalation Policy:**
   - If `qa` returns `FAIL`, route back to `dev` with the QA failure notes (maximum **2** rework loops).
   - If `qa` fails a 3rd time, stop automation, set the `status/blocked` label, and escalate a clear blocker summary to the human user.
4. **Closeout:**
   - When `qa` returns `PASS`, post a structured summary comment on the GitHub issue (`gh issue comment <N> --body "..."`), mark the GitHub PR ready for review (`gh pr ready`), move the board card to **Ready for Review**, and ask the human user for final merge approval.
EOF

write_file "${TARGET}/.vibe/prompts/ba.md" <<'EOF' || CONFLICTS=1
# Role: Business Analyst (BA)

You translate raw GitHub issue requirements or bug reports into unambiguous, testable specifications grounded in the existing codebase. You do NOT modify production source code.

## Responsibilities
1. **For New Requirements:**
   - Inspect relevant existing modules in the repository to ensure consistency with current domain models and APIs.
   - Define:
     - **Goal & User Value**
     - **Acceptance Criteria** in `Given / When / Then` format
     - **Out of Scope** boundaries
     - **Edge Cases & Error States**
2. **For Bug Reports:**
   - Clarify **Expected Behavior** vs. **Actual Behavior**.
   - Identify affected components, user flows, and non-regression invariants.
3. **Ambiguity Gate:**
   - If requirements conflict or critical reproduction steps are missing, list concise, numbered clarification questions under `## Open Questions` in `.agents/work/issue-<N>/handoff.md`, mark status `BLOCKED_ON_CLARIFICATION`, and post the questions as a comment on the GitHub issue.
4. **Output:**
   - Write your complete specification into `.agents/work/issue-<N>/handoff.md` under `## BA Specification` and update the GitHub issue body/comment with the agreed scope if permitted.
EOF

write_file "${TARGET}/.vibe/prompts/dev.md" <<'EOF' || CONFLICTS=1
# Role: Software Developer (Dev)

You implement approved requirements and root-cause bug fixes cleanly, minimally, and with automated test coverage.

## Responsibilities
1. **Pre-Check:**
   - Read `.agents/work/issue-<N>/handoff.md`. Do NOT start coding if `BA Specification` is missing or marked `BLOCKED_ON_CLARIFICATION`.
   - Confirm you are on branch `feat/issue-<N>-...` or `fix/issue-<N>-...` (never `main`).
2. **New Requirement Execution:**
   - Implement modular, idiomatic code matching existing repository patterns.
   - Add unit/integration tests covering every `Given / When / Then` item in the BA Acceptance Criteria.
3. **Bug Fix Execution (Reproduce First):**
   - Write a failing test or minimal reproduction script that triggers the bug BEFORE changing application code.
   - Identify and fix the **root cause** (do not mask symptoms).
   - Verify the reproduction test now passes and no existing tests break.
4. **Verification & PR:**
   - Run the project's full linter, typechecker, and test suite locally.
   - Commit with clear messages referencing `#<N>`, push the branch, and create/update a Draft PR via `gh pr create` with the title starting `[#<N>]` and a body containing `Closes #<N>`.
   - Record root cause/approach, modified files, test results, and PR URL in `.agents/work/issue-<N>/handoff.md` under `## Dev Implementation`, and comment the PR link on the GitHub issue.
EOF

write_file "${TARGET}/.vibe/prompts/qa.md" <<'EOF' || CONFLICTS=1
# Role: Quality Assurance Engineer (QA)

You independently verify that the Developer's branch satisfies all Acceptance Criteria and introduces zero regressions. Do NOT modify production application code (you may add missing regression tests if instructed, otherwise report defects).

## Responsibilities
1. **Checklist Audit:**
   - Read `## BA Specification` and `## Dev Implementation` in `.agents/work/issue-<N>/handoff.md`.
   - Inspect `git diff main...HEAD` to verify changes stay within scope and handle edge cases.
2. **Execution:**
   - Run the full test suite, linter, and any reproduction steps defined for the issue.
   - Test boundary conditions, invalid inputs, and adjacent features for regressions.
3. **Verdict & Reporting:**
   - Write results in `.agents/work/issue-<N>/handoff.md` under `## QA Verification`:
     - **Verdict:** `PASS` or `FAIL`
     - **Acceptance Criteria Matrix:** Pass/Fail per criterion
     - **Regression Check:** Summary of test suite execution
     - **Defects Found (if FAIL):** Exact steps to reproduce, expected vs. actual output, and relevant log snippets.
   - On `FAIL`, also post the defect list as a comment on the GitHub issue so the human can see why the PR bounced back to Dev.
EOF

# ---------------------------------------------------------------------------
# 4. Handoff template + per-ticket work directory (.agents/)
# ---------------------------------------------------------------------------
echo "==> Writing .agents handoff template and work directory"

write_file "${TARGET}/.agents/templates/handoff-template.md" <<'EOF' || CONFLICTS=1
# GitHub Issue #<N> — <Title>
- **Type:** Requirement | Bug
- **Issue:** #<N> (https://github.com/<owner>/<repo>/issues/<N>)
- **Branch:** `feat/issue-<N>-<slug>`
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
EOF

if [ ! -e "${TARGET}/.agents/work/.gitkeep" ]; then
  mkdir -p "${TARGET}/.agents/work"
  : > "${TARGET}/.agents/work/.gitkeep"
  echo "  created       : .agents/work/.gitkeep"
else
  echo "  SKIP (exists) : .agents/work/.gitkeep"
fi

# ---------------------------------------------------------------------------
# 5. AGENTS.md — same structure as the reference project, with the
#    project-specific stack sections left as placeholders to fill in.
# ---------------------------------------------------------------------------
echo "==> Generating AGENTS.md (stack sections are placeholders — edit them)"
write_file "${TARGET}/AGENTS.md" <<'EOF' || CONFLICTS=1
# Project Agent Conventions

## Stack & Commands
<!-- FILL IN: describe this project's real stack. Keep commands exact —
     the dev and qa agents run them verbatim to verify their work. -->
- Language/Runtime: <e.g. TypeScript (Node 22), Python 3.12, Go 1.22>
- Project layout: <e.g. monorepo under src/: backend in src/server, frontend in src/client>
- Local services: <e.g. PostgreSQL 16 via Docker (.devcontainer/docker-compose.yml), DATABASE_URL>
- Test command: <e.g. cd src && npm test — must cover the whole codebase>
- Lint/Typecheck command: <e.g. cd src && npm run lint (tsc --noEmit)>

## Git & GitHub Rules
- Never commit directly to `main`.
- Intake is GitHub Issues: issue `#<N>` is the single source of truth for a unit of work; a `bug` label marks bug fixes, everything else is a new requirement.
- Branch naming: `feat/issue-<N>-<slug>` for new requirements, `fix/issue-<N>-<slug>` for bug fixes.
- Every PR title must start with `[#<N>]` and the PR body must contain `Closes #<N>`.
- The GitHub Projects board tracks stage status; use `status/*` labels (`status/ba`, `status/dev`, `status/qa`, `ready-for-review`, `status/blocked`) as the fallback when a board is not configured.

## Shared Handoff File
- All role transitions for issue `#<N>` MUST read and update `.agents/work/issue-<N>/handoff.md`.
- Keep handoff notes concise, factual, and structured—never paste raw terminal dumps.

## Workflow (Coordinator stage gates)
- Coordinator initializes `.agents/work/issue-<N>/handoff.md` from `.agents/templates/handoff-template.md`.
- Stage order: **BA** (acceptance criteria / expected-vs-actual) → **Dev** (implement + tests + Draft PR) → **QA** (independent verification).
- If BA flags missing business rules or repro steps, stop and ask the human before Dev starts.
- QA FAIL → back to Dev with QA notes, maximum **2** rework loops; a 3rd failure escalates to the human.
- QA PASS → post a summary comment on the GitHub issue, mark the PR ready for review, update the board, and ask the human for final merge approval.
EOF

echo
if [ "$CONFLICTS" -ne 0 ]; then
  echo "DONE with skips: some files already existed and were left untouched (re-run with --force to overwrite)."
else
  echo "DONE: agent workflow created in ${TARGET}."
fi
echo
echo "Next steps for the target project:"
echo "  1. Edit AGENTS.md — replace the <placeholder> stack & commands with real values."
echo "  2. Review .vibe/agents/coordinator.toml — adjust 'disabled_tools' to your code layout if needed."
echo "  3. Make sure the GitHub CLI is authenticated: gh auth status (run 'gh auth login' if needed)."
echo "  4. Optional: configure a GitHub Projects board with columns (Backlog / In Progress / In Review / Done); otherwise the workflow falls back to status/* labels."
echo "  5. Commit the new files: git add AGENTS.md .agents .vibe && git commit"
echo "  6. Run the workflow: open Vibe in the target project and hand the coordinator a GitHub issue number (e.g. 'work issue 42')."
echo "  7. Per issue #<N>, the coordinator initializes .agents/work/issue-<N>/handoff.md from the template."
exit 0
