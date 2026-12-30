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
