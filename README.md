# Nightshift Debt Crew

An autonomous, crash-safe **Omega** multi-agent team built with **Tirion** that clears low-risk **SonarQube Cloud** technical debt overnight on a target repository—with every code edit performed by `tirion --prompt` and every PR gated by SonarQube Cloud and tests.

## Architecture

- **Scout (`src/agents/scout.ts`)**: Queries open SonarQube Cloud issues, filters to a safe-rule allowlist, and escalates security/complexity/untested logic to humans.
- **Fixer (`src/agents/fixer.ts`)**: Checks out an isolated `nightshift/<issue-key>` branch and invokes `tirion --prompt` with scoped constraints.
- **Checker (`src/agents/checker.ts`)**: Enforces 6 acceptance checks (original issue resolved, tests pass, zero new issues, PR quality gate green, diff within limits, diff near flagged lines).
- **State & Logs (`src/state.ts`)**: Persists issue state atomically to `state.json` after every transition, stores agent memory via `@future-agi/omega-memory`, and writes timestamped JSONL logs to `runs/`.
- **Reporter (`src/reporter.ts`)**: Plain-code morning report generator (`report.md`) built strictly from saved `state.json` and `runs/` logs.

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
4. Run the crew:
   ```bash
   npm start
   ```

## License

MIT
