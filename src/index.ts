import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAgent } from '@future-agi/omega-sdk';
import { captureBaseline, loadBaseline } from './baseline.js';
import { removeWorktree } from './git.js';
import { generateReport, sendDiscordReport } from './reporter.js';
import { runNightshiftShift } from './scheduler.js';
import { StateManager } from './state.js';
import { createCheckerAgent, runRepoTests, verifyAndSubmitPr } from './agents/checker.js';
import { createFixerAgent, fixIssueInWorktree } from './agents/fixer.js';
import { createScoutAgent, scoutTargetRepo } from './agents/scout.js';

if (fs.existsSync(path.resolve('.env')) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(path.resolve('.env'));
}

const KILL_SWITCH_FILE = path.resolve(process.env.KILL_SWITCH_FILE ?? './STOP_NIGHTSHIFT');
const BASELINE_FILE = path.resolve(process.env.BASELINE_FILE_PATH ?? './baseline.json');
const DAILY_BUDGET_USD = Number(process.env.DAILY_BUDGET_USD ?? '5');
const MAX_ATTEMPTS = Number(process.env.MAX_ATTEMPTS_PER_ISSUE ?? '2');
const MAX_CHANGED_LINES = Number(process.env.MAX_CHANGED_LINES ?? '40');
const MAX_CHANGED_FILES = Number(process.env.MAX_CHANGED_FILES ?? '3');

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

  let baseline = loadBaseline(BASELINE_FILE);
  if (!baseline && sonarProjectKey && targetRepoPath) {
    baseline = await captureBaseline({
      baselineFilePath: BASELINE_FILE,
      sonarHostUrl,
      sonarProjectKey,
      sonarToken,
      targetRepoPath,
      runTests: runRepoTests,
    });
    state.addLogEntry({
      agent: 'system',
      step: `Captured baseline snapshot: ${baseline.openIssueCount} open issues, testsPassed=${baseline.testsPassed}.`,
      status: 'info',
    });
  }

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

    if (issue.status === 'fixing' || issue.status === 'checking') {
      state.addLogEntry({
        agent: 'system',
        issueId: issue.id,
        step: `Resumed in-flight issue ${issue.id} from saved status '${issue.status}' (attempt ${issue.attempts}).`,
        status: 'info',
      });
    }

    try {
      let currentIssue = issue;
      if (currentIssue.status === 'queued' || currentIssue.status === 'fixing') {
        const nextAttempt = currentIssue.attempts + 1;
        state.updateIssueStatus(currentIssue.id, 'fixing', { attempts: nextAttempt });
        currentIssue = state.getIssue(currentIssue.id) ?? currentIssue;
        state.addLogEntry({
          agent: 'fixer',
          issueId: currentIssue.id,
          step: `Fixer starting attempt ${nextAttempt} via tirion --prompt on ${currentIssue.branchName}`,
          status: 'info',
        });

        await runAgent(fixer, `Prepare fix for ${currentIssue.id} (${currentIssue.rule}).`);
        const fixRes = await fixIssueInWorktree(currentIssue, targetRepoPath, worktreeRoot);
        console.log(`[Fixer] ${currentIssue.id}: edited ${fixRes.diff.changedFiles} file(s), ${fixRes.diff.changedLines} line(s)`);
        state.addLogEntry({
          agent: 'fixer',
          issueId: currentIssue.id,
          step: `Tirion edited ${fixRes.diff.changedFiles} file(s), ${fixRes.diff.changedLines} line(s).`,
          status: 'info',
          details: { tirionSummary: fixRes.stdout.trim().slice(0, 300) },
        });
        state.updateIssueStatus(currentIssue.id, 'checking');
        currentIssue = state.getIssue(currentIssue.id) ?? currentIssue;
      }

      const checkOut = await runAgent(checker, `Verify PR checks for ${currentIssue.id}.`);
      state.addLogEntry({
        agent: 'checker',
        issueId: currentIssue.id,
        step: `Checker evaluating ${currentIssue.id}: ${String(checkOut.content)}`,
        status: 'info',
      });

      const verdict = await verifyAndSubmitPr({
        issue: currentIssue,
        repoPath: targetRepoPath,
        worktreePath,
        githubRepo,
        githubToken,
        sonarHostUrl,
        sonarProjectKey,
        sonarToken,
        baselineIssueKeys: baseline?.openIssueKeys,
        maxChangedLines: MAX_CHANGED_LINES,
        maxChangedFiles: MAX_CHANGED_FILES,
      });

      if (verdict.accepted) {
        state.updateIssueStatus(currentIssue.id, 'accepted', {
          prNumber: verdict.prNumber,
          prUrl: verdict.prUrl,
        });
        state.addLogEntry({
          agent: 'checker',
          issueId: currentIssue.id,
          step: `Accepted PR: ${verdict.prUrl ?? currentIssue.branchName}`,
          status: 'success',
        });
      } else {
        const reason = verdict.failedChecks.join(', ');
        const retryable = currentIssue.attempts < MAX_ATTEMPTS;
        state.updateIssueStatus(currentIssue.id, retryable ? 'queued' : 'rejected', {
          prNumber: verdict.prNumber,
          prUrl: verdict.prUrl,
          rejectionReason: reason,
        });
        state.addLogEntry({
          agent: 'checker',
          issueId: currentIssue.id,
          step: `Rejected (${reason}); ${retryable ? 're-queued for retry' : 'marked rejected'}.`,
          status: 'warn',
        });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const retryable = issue.attempts < MAX_ATTEMPTS;
      state.updateIssueStatus(issue.id, retryable ? 'queued' : 'rejected', {
        rejectionReason: msg,
      });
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
    baselineFilePath: BASELINE_FILE,
  });
}

async function main(): Promise<void> {
  const isShiftMode = process.argv.includes('--shift');
  const maxIssues = Number(process.env.MAX_ISSUES_PER_RUN ?? '1');

  if (!isShiftMode) {
    await runNightshiftCycle(maxIssues);
    return;
  }

  const shiftDurationHours = Number(process.env.SHIFT_DURATION_HOURS ?? '6');
  const waveIntervalMinutes = Number(process.env.WAVE_INTERVAL_MINUTES ?? '20');
  const discordWebhookUrl = process.env.DISCORD_WEBHOOK_URL ?? '';

  await runNightshiftShift({
    shiftDurationHours,
    waveIntervalMinutes,
    killSwitchFile: KILL_SWITCH_FILE,
    dailyBudgetUsd: DAILY_BUDGET_USD,
    stateFilePath: process.env.STATE_FILE_PATH,
    runsDir: process.env.RUNS_DIR,
    runWave: async () => {
      await runNightshiftCycle(maxIssues);
    },
    onShiftComplete: async () => {
      const markdown = generateReport({
        stateFilePath: process.env.STATE_FILE_PATH,
        runsDir: process.env.RUNS_DIR,
        baselineFilePath: BASELINE_FILE,
      });
      if (discordWebhookUrl) {
        await sendDiscordReport(discordWebhookUrl, markdown);
      }
    },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('Nightshift fatal error:', err);
    process.exitCode = 1;
  });
}
