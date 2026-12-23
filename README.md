# Nightshift Debt Crew

An autonomous, crash-safe **Omega** multi-agent team built with **Tirion** that clears low-risk **SonarQube Cloud** technical debt overnight on a target repository—with every code edit performed by `tirion --prompt` and every PR gated by SonarQube Cloud and tests.

## Architecture

- **Scout (`src/agents/scout.ts`)**: Queries open SonarQube Cloud issues, filters to a safe-rule allowlist, and escalates security/complexity/untested logic to humans.
- **Fixer (`src/agents/fixer.ts`)**: Checks out an isolated `nightshift/<issue-key>` branch in an isolated git worktree and invokes `tirion --prompt` with scoped constraints.
- **Checker (`src/agents/checker.ts`)**: Enforces 6 acceptance checks (original issue resolved, tests pass, zero new issues, PR quality gate green, diff within limits, diff near flagged lines).
- **State & Logs (`src/state.ts`)**: Persists issue state atomically to `state.json` after every transition, stores agent memory via `@future-agi/omega-memory`, and writes timestamped JSONL logs to `runs/`.
- **Reporter (`src/reporter.ts`)**: Plain-code morning report generator (`report.md`) built strictly from saved `state.json` and `runs/` logs, with optional Discord webhook delivery.

## Design Guardrails (Why Teams Can Trust It Overnight)

- **Deterministic guardrails over LLM guesswork:** Triage allowlists (`Scout`), the 6-check acceptance gate & unified-diff proximity check (`Checker`), and the morning report (`Reporter`) are enforced in deterministic TypeScript—so agents can never hallucinate issue counts, invent report results, or bypass SonarQube Cloud. Every actual code edit is delegated to `tirion --prompt`.
- **Crash-safe & idempotent:** State is saved atomically after every status change, and `Checker` checks for an existing open PR before creating one—so killing the process mid-fix (`Ctrl + C`) and restarting resumes from the last saved step with zero duplicate PRs.
- **Hard blast-radius caps:** Max 40 changed lines and 3 files per fix, max 2 attempts per issue, daily dollar budget cap, and a `STOP_NIGHTSHIFT` kill-switch file.

## Verified 6-Hour Unattended Run

- **Target repo:** `aaliya1719/express` (75 open SonarQube issues, 1,290 tests)
- **Logs & Artifacts:** `runs/2026-12-21.jsonl`, `state.json`, `baseline.json`, and `report.md`
- **Outcome:** 14 verified PRs accepted (`#2`–`#16`), 7 rejected/rolled back (`tests_failed`, `quality_gate_failed`, `no_changes_produced`), and 49 security/workflow items escalated to humans.

## Setup

1. Install dependencies (Node.js 22.18+ required):
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and fill in your SonarQube Cloud, GitHub, and target repo settings.
3. Build, test, and lint:
   ```bash
   npm run build
   npm test
   npm run lint
   ```
4. Run a single wave or a full 6-hour overnight shift:
   ```bash
   npm start
   # or for the continuous 6h+ shift:
   npm run shift
   ```

## AI Tools & Models Used

- **Tirion (Sonar):** Primary coding agent used to scaffold the repository and perform every automated code edit via `tirion --prompt`.
- **Model Backends:** `gemini-3.5-flash-lite` (Google AI Studio) as Tirion's primary model, with `gpt-4.1` (GitHub Copilot) as the automatic `429` fallback.

## License

MIT
