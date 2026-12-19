import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAgent } from '@future-agi/omega-sdk';
import { StateManager } from './state.js';
import { generateReport } from './reporter.js';
import { removeWorktree } from './git.js';
import { createScoutAgent, scoutTargetRepo } from './agents/scout.js';
import { createFixerAgent, fixIssueInWorktree } from './agents/fixer.js';
import { createCheckerAgent, verifyAndSubmitPr } from './agents/checker.js';

if (fs.existsSync(path.resolve('.env')) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(path.resolve('.env'));
}

const KILL_SWITCH_FILE = path.resolve(process.env.KILL_SWITCH_FILE ?? './STOP_NIGHTSHIFT');
const DAILY_BUDGET_USD = Number(process.env.DAILY_BUDGET_USD ?? '5');
const MAX_ATTEMPTS = Number(process.env.MAX_ATTEMPTS_PER_ISSUE ?? '2');

export async function runNightshiftCycle(maxIssues = 1): Promise<void> {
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

  const sonarHostUrl = process.env.SONAR_HOST_URL ?? 'https://sonarcloud.io';
  const sonarProjectKey = process.env.SONAR_PROJECT_KEY ?? '';
  const sonarToken = process.env.SONAR_TOKEN;
  const targetRepoPath = process.env.TARGET_REPO_PATH ?? '';
  const githubRepo = process.env.GITHUB_REPO ?? '';
  const githubToken = process.env.GITHUB_TOKEN ?? '';
  const worktreeRoot = path.resolve('./worktrees');

  const resumableBefore = state.getResumableIssues();
  state.addLogEntry({
    agent: 'system',
    step: `Nightshift startup: ${resumableBefore.length} resumable issue(s) found.`,
    status: 'info',
  });

  const scout = createScoutAgent(process.env.SCOUT_MODEL ?? 'echo');
  const fixer = createFixerAgent(process.env.FIXER_MODEL ?? 'echo');
  const checker = createCheckerAgent(process.env.CHECKER_MODEL ?? 'echo');

  if (sonarProjectKey) {
    await scoutTargetRepo(state, {
      sonarHostUrl,
      sonarProjectKey,
      sonarToken,
      maxNewIssues: maxIssues,
    });
  } else {
    const scoutOut = await runAgent(scout, 'No SONAR_PROJECT_KEY configured; skipping live fetch.');
    state.addLogEntry({
      agent: 'scout',
      step: `Scout skipped live fetch: ${String(scoutOut.content)}`,
      status: 'info',
    });
  }

  let processed = 0;
  for (const issue of state.getResumableIssues()) {
    if (processed >= maxIssues) break;
    if (fs.existsSync(KILL_SWITCH_FILE)) {
      state.addLogEntry({
        agent: 'system',
        issueId: issue.id,
        step: 'Kill switch triggered mid-shift; stopping cleanly.',
        status: 'warn',
      });
      break;
    }

    processed += 1;
    const worktreePath = path.join(worktreeRoot, issue.id.replace(/[^a-zA-Z0-9_-]/g, '-'));

    try {
      if (issue.status === 'queued' || issue.status === 'fixing') {
        const nextAttempt = issue.attempts + 1;
        state.updateIssueStatus(issue.id, 'fixing', { attempts: nextAttempt });
        state.addLogEntry({
          agent: 'fixer',
          issueId: issue.id,
          step: `Fixer starting attempt ${nextAttempt} via tirion --prompt on ${issue.branchName}`,
          status: 'info',
        });

        await runAgent(fixer, `Prepare fix for ${issue.id} (${issue.rule}).`);
        const fixRes = await fixIssueInWorktree(issue, targetRepoPath, worktreeRoot);
        console.log(`[Fixer] ${issue.id}: edited ${fixRes.diff.changedFiles} file(s), ${fixRes.diff.changedLines} line(s)`);
        state.addLogEntry({
          agent: 'fixer',
          issueId: issue.id,
          step: `Tirion edited ${fixRes.diff.changedFiles} file(s), ${fixRes.diff.changedLines} line(s).`,
          status: 'info',
          details: { tirionSummary: fixRes.stdout.trim().slice(0, 300) },
        });
        state.updateIssueStatus(issue.id, 'checking');
      }

      const checkOut = await runAgent(checker, `Verify PR checks for ${issue.id}.`);
      state.addLogEntry({
        agent: 'checker',
        issueId: issue.id,
        step: `Checker evaluating ${issue.id}: ${String(checkOut.content)}`,
        status: 'info',
      });

      const verdict = await verifyAndSubmitPr({
        issue,
        repoPath: targetRepoPath,
        worktreePath,
        githubRepo,
        githubToken,
        sonarHostUrl,
        sonarProjectKey,
        sonarToken,
      });

      if (verdict.accepted) {
        state.updateIssueStatus(issue.id, 'accepted', { prUrl: verdict.prUrl });
        state.addLogEntry({
          agent: 'checker',
          issueId: issue.id,
          step: `Accepted PR: ${verdict.prUrl ?? issue.branchName}`,
          status: 'success',
        });
      } else {
        const reason = verdict.failedChecks.join(', ');
        const retryable = issue.attempts < MAX_ATTEMPTS;
        state.updateIssueStatus(issue.id, retryable ? 'queued' : 'rejected', {
          rejectionReason: reason,
        });
        state.addLogEntry({
          agent: 'checker',
          issueId: issue.id,
          step: `Rejected (${reason}); ${retryable ? 're-queued for retry' : 'marked rejected'}.`,
          status: 'warn',
        });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      state.updateIssueStatus(issue.id, 'rejected', { rejectionReason: msg });
      state.addLogEntry({
        agent: 'system',
        issueId: issue.id,
        step: `Error processing issue: ${msg}`,
        status: 'error',
      });
    } finally {
      if (targetRepoPath) {
        await removeWorktree(targetRepoPath, worktreePath);
      }
    }
  }

  generateReport({
    stateFilePath: process.env.STATE_FILE_PATH,
    runsDir: process.env.RUNS_DIR,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const maxIssues = Number(process.env.MAX_ISSUES_PER_RUN ?? '1');
  runNightshiftCycle(maxIssues).catch((err) => {
    console.error('Nightshift fatal error:', err);
    process.exitCode = 1;
  });
}
