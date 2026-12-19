import fs from 'node:fs';
import path from 'node:path';
import { runAgent } from '@future-agi/omega-sdk';
import { StateManager } from './state.js';
import { generateReport } from './reporter.js';
import { createScoutAgent } from './agents/scout.js';
import { createFixerAgent } from './agents/fixer.js';
import { createCheckerAgent } from './agents/checker.js';

const KILL_SWITCH_FILE = path.resolve(process.env.KILL_SWITCH_FILE ?? './STOP_NIGHTSHIFT');
const DAILY_BUDGET_USD = Number(process.env.DAILY_BUDGET_USD ?? '5');

export async function runNightshiftCycle(): Promise<void> {
  const state = new StateManager({
    stateFilePath: process.env.STATE_FILE_PATH,
    runsDir: process.env.RUNS_DIR,
  });

  if (fs.existsSync(KILL_SWITCH_FILE)) {
    state.addLogEntry({
      agent: 'system',
      step: 'Kill switch file detected; halting nightshift cycle.',
      status: 'warn',
    });
    return;
  }

  if (state.getTotalCostUsd() >= DAILY_BUDGET_USD) {
    state.addLogEntry({
      agent: 'system',
      step: 'Daily budget cap reached; halting nightshift cycle.',
      status: 'warn',
    });
    return;
  }

  const resumable = state.getResumableIssues();
  state.addLogEntry({
    agent: 'system',
    step: `Nightshift startup: ${resumable.length} resumable issue(s) found.`,
    status: 'info',
  });

  const scout = createScoutAgent(process.env.SCOUT_MODEL ?? 'echo');
  const fixer = createFixerAgent(process.env.FIXER_MODEL ?? 'echo');
  const checker = createCheckerAgent(process.env.CHECKER_MODEL ?? 'echo');

  const scoutOut = await runAgent(scout, 'Check SonarQube backlog and queue safe issues.');
  state.addLogEntry({
    agent: 'scout',
    step: `Scout completed: ${String(scoutOut.content)}`,
    status: 'info',
  });

  for (const issue of state.getResumableIssues()) {
    if (fs.existsSync(KILL_SWITCH_FILE)) {
      state.addLogEntry({
        agent: 'system',
        issueId: issue.id,
        step: 'Kill switch triggered mid-shift; stopping cleanly.',
        status: 'warn',
      });
      break;
    }

    if (issue.status === 'queued' || issue.status === 'fixing') {
      state.updateIssueStatus(issue.id, 'fixing');
      const fixOut = await runAgent(fixer, `Prepare fix for ${issue.id} (${issue.rule}).`);
      state.addLogEntry({
        agent: 'fixer',
        issueId: issue.id,
        step: `Fixer step completed: ${String(fixOut.content)}`,
        status: 'info',
      });
      state.updateIssueStatus(issue.id, 'checking');
    }

    if (issue.status === 'checking') {
      const checkOut = await runAgent(checker, `Verify PR checks for ${issue.id}.`);
      state.addLogEntry({
        agent: 'checker',
        issueId: issue.id,
        step: `Checker step completed: ${String(checkOut.content)}`,
        status: 'info',
      });
    }
  }

  generateReport({
    stateFilePath: process.env.STATE_FILE_PATH,
    runsDir: process.env.RUNS_DIR,
  });
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}`) {
  runNightshiftCycle().catch((err) => {
    console.error('Nightshift fatal error:', err);
    process.exitCode = 1;
  });
}
