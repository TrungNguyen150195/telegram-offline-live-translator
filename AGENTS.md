# Project Agent Conventions

## Stack & Commands
<!-- FILL IN: describe this project's real stack. Keep commands exact —
     the dev and qa agents run them verbatim to verify their work. -->
- Language/Runtime: <e.g. TypeScript (Node 22), Python 3.12, Go 1.22>
- Project layout: <e.g. monorepo under src/: backend in src/server, frontend in src/client>
- Local services: <e.g. PostgreSQL 16 via Docker (.devcontainer/docker-compose.yml), DATABASE_URL>
- Test command: <e.g. cd src && npm test — must cover the whole codebase>
- Lint/Typecheck command: <e.g. cd src && npm run lint (tsc --noEmit)>

## Git & Jira Rules
- Never commit directly to `main`.
- Branch naming: `feat/<JIRA-KEY>-<slug>` for new requirements, `fix/<JIRA-KEY>-<slug>` for bug fixes.
- Every PR title must start with `[<JIRA-KEY>]` and link the Jira issue in the PR body.

## Shared Handoff File
- All role transitions for ticket `<JIRA-KEY>` MUST read and update `.agents/work/<JIRA-KEY>/handoff.md`.
- Keep handoff notes concise, factual, and structured—never paste raw terminal dumps.

## Workflow (Coordinator stage gates)
- Coordinator initializes `.agents/work/<JIRA-KEY>/handoff.md` from `.agents/templates/handoff-template.md`.
- Stage order: **BA** (acceptance criteria / expected-vs-actual) → **Dev** (implement + tests + Draft PR) → **QA** (independent verification).
- If BA flags missing business rules or repro steps, stop and ask the human before Dev starts.
- QA FAIL → back to Dev with QA notes, maximum **2** rework loops; a 3rd failure escalates to the human.
- QA PASS → post a Jira summary, mark the PR ready for review, ask the human for final merge approval.
