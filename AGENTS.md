# Project Agent Conventions

## Stack & Commands
- Language/Runtime: TypeScript 5.7 (Vite 5 + Preact 10 web app; Node 22 for the backend and tests)
- Project layout: Mini App frontend in src/ (app/, audio/, asr/, mt/, models/, session/, telegram/, features/, shared/); backend in server/index.mjs (Node http, no framework); unit/integration tests in tests/
- Local services: none required. Backend needs TELEGRAM_BOT_TOKEN env (never hardcoded). Vite dev server on :5173, backend on :8787
- Test command: npm test (vitest run — headless; mic/WASM/model layers mocked behind interfaces)
- Lint/Typecheck command: npm run lint (eslint .) and npm run typecheck (tsc --noEmit)
- Build command: npm run build (tsc --noEmit && vite build -> dist/)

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
