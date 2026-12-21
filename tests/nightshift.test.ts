import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runAgent } from '@future-agi/omega-sdk';
import { StateManager } from '../src/state.js';
import { classifyRule, createScoutAgent } from '../src/agents/scout.js';
import { buildBranchName, buildTirionPrompt, createFixerAgent } from '../src/agents/fixer.js';
import { evaluateChecks, createCheckerAgent, countNewPrIssues } from '../src/agents/checker.js';
import { generateReport, formatDiscordSummary } from '../src/reporter.js';
import { saveBaseline, loadBaseline } from '../src/baseline.js';
import { parseUnifiedDiffHunks, reviewDiffProximity } from '../src/diffReview.js';
import { computeBackoffMs, runNightshiftShift } from '../src/scheduler.js';
import type { IssueRecord } from '../src/types.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Nightshift Debt Crew', () => {
  it('persists state and resumes only unfinished issues after restart', () => {
    const dir = makeTempDir();
    const stateFilePath = path.join(dir, 'state.json');
    const runsDir = path.join(dir, 'runs');
    const memoryFilePath = path.join(dir, 'memory.json');

    const firstRun = new StateManager({ stateFilePath, runsDir, memoryFilePath });
    const doneIssue: IssueRecord = {
      id: 'SQ-1',
      rule: 'typescript:S1128',
      file: 'src/a.ts',
      line: 1,
      message: 'Remove unused import',
      severity: 'MINOR',
      status: 'accepted',
      attempts: 1,
      branchName: 'nightshift/SQ-1',
      costUsd: 0.01,
      updatedAt: new Date().toISOString(),
    };
    const crashedIssue: IssueRecord = {
      id: 'SQ-2',
      rule: 'typescript:S1481',
      file: 'src/b.ts',
      line: 12,
      message: 'Remove unused variable',
      severity: 'MINOR',
      status: 'fixing',
      attempts: 1,
      branchName: 'nightshift/SQ-2',
      costUsd: 0.02,
      updatedAt: new Date().toISOString(),
    };

    firstRun.upsertIssue(doneIssue);
    firstRun.upsertIssue(crashedIssue);
    firstRun.addLogEntry({
      agent: 'fixer',
      issueId: 'SQ-2',
      step: 'Started fix before simulated crash',
      status: 'info',
    });

    // Simulate process restart
    const restarted = new StateManager({ stateFilePath, runsDir, memoryFilePath });
    const resumable = restarted.getResumableIssues();
    expect(resumable).toHaveLength(1);
    expect(resumable[0]?.id).toBe('SQ-2');
    expect(restarted.getTotalCostUsd()).toBeCloseTo(0.03);
  });

  it('classifies safe rules vs human-escalation rules', () => {
    expect(classifyRule('typescript:S1128', 'Remove unused import')).toBe('auto_fix');
    expect(classifyRule('typescript:S1854', 'Remove useless assignment')).toBe('auto_fix');
    expect(classifyRule('typescript:S3776', 'Refactor this function to reduce Cognitive Complexity')).toBe('escalate');
    expect(classifyRule('typescript:S2068', 'Security hotspot: hardcoded credential')).toBe('escalate');
  });

  it('builds deterministic branch names and scoped tirion prompts', () => {
    expect(buildBranchName('AX92/issue:1')).toBe('nightshift/AX92-issue-1');
    const prompt = buildTirionPrompt({
      id: 'SQ-10',
      rule: 'typescript:S1128',
      file: 'src/app.ts',
      line: 4,
      message: 'Unused import foo',
      severity: 'MINOR',
      status: 'queued',
      attempts: 0,
      branchName: 'nightshift/SQ-10',
      costUsd: 0,
      updatedAt: new Date().toISOString(),
    });
    expect(prompt).toContain('SQ-10');
    expect(prompt).toContain('src/app.ts');
    expect(prompt).toContain('40 lines');
  });

  it('enforces all six Checker acceptance gates', () => {
    const pass = evaluateChecks({
      originalIssueGone: true,
      testsPassed: true,
      newIssuesCount: 0,
      qualityGatePassed: true,
      changedLines: 10,
      changedFiles: 1,
      diffNearFlaggedLines: true,
    });
    expect(pass.accepted).toBe(true);
    expect(pass.failedChecks).toEqual([]);

    const fail = evaluateChecks({
      originalIssueGone: false,
      testsPassed: false,
      newIssuesCount: 1,
      qualityGatePassed: false,
      changedLines: 55,
      changedFiles: 4,
      diffNearFlaggedLines: false,
    });
    expect(fail.accepted).toBe(false);
    expect(fail.failedChecks).toHaveLength(6);
  });

  it('generates an honest morning report from saved state and logs', () => {
    const dir = makeTempDir();
    const stateFilePath = path.join(dir, 'state.json');
    const runsDir = path.join(dir, 'runs');
    const outputPath = path.join(dir, 'report.md');

    const sm = new StateManager({
      stateFilePath,
      runsDir,
      memoryFilePath: path.join(dir, 'memory.json'),
    });
    sm.upsertIssue({
      id: 'SQ-99',
      rule: 'typescript:S1481',
      file: 'src/utils.ts',
      line: 8,
      message: 'Unused variable',
      severity: 'MINOR',
      status: 'rejected',
      attempts: 2,
      branchName: 'nightshift/SQ-99',
      rejectionReason: 'Unit tests failed after retry',
      costUsd: 0.04,
      updatedAt: new Date().toISOString(),
    });
    sm.addLogEntry({
      agent: 'system',
      step: 'Resumed after crash at step 4',
      status: 'info',
    });

    const md = generateReport({ stateFilePath, runsDir, outputPath });
    expect(md).toContain('# Nightshift Morning Report');
    expect(md).toContain('SQ-99');
    expect(md).toContain('Unit tests failed after retry');
    expect(fs.existsSync(outputPath)).toBe(true);
  });

  it('constructs and runs Scout, Fixer, and Checker Omega agents', async () => {
    const scout = createScoutAgent('echo');
    const fixer = createFixerAgent('echo');
    const checker = createCheckerAgent('echo');

    const scoutOut = await runAgent(scout, 'ping');
    const fixerOut = await runAgent(fixer, 'ping');
    const checkerOut = await runAgent(checker, 'ping');

    expect(scoutOut.content).toBeTruthy();
    expect(fixerOut.content).toBeTruthy();
    expect(checkerOut.content).toBeTruthy();
  });

  it('parses unified diff hunks and validates proximity to flagged line', () => {
    const nearDiff = [
      'diff --git a/lib/utils.js b/lib/utils.js',
      '--- a/lib/utils.js',
      '+++ b/lib/utils.js',
      '@@ -110,3 +110,3 @@ function parse(val) {',
      '-  return parseFloat(val);',
      '+  return Number.parseFloat(val);',
    ].join('\n');

    const hunks = parseUnifiedDiffHunks(nearDiff);
    expect(hunks).toHaveLength(1);
    expect(hunks[0]?.startLine).toBe(110);

    expect(reviewDiffProximity(nearDiff, 'lib/utils.js', 111).nearFlaggedLines).toBe(true);
    expect(reviewDiffProximity(nearDiff, 'lib/utils.js', 250).nearFlaggedLines).toBe(false);
    expect(reviewDiffProximity(nearDiff, 'lib/other.js', 111).nearFlaggedLines).toBe(false);
  });

  it('saves and loads baseline snapshots and filters out pre-existing issues', () => {
    const dir = makeTempDir();
    const baselinePath = path.join(dir, 'baseline.json');

    saveBaseline(baselinePath, {
      capturedAt: '2026-12-21T10:00:00.000Z',
      mainBranch: 'master',
      openIssueCount: 2,
      openIssueKeys: ['OLD-1', 'OLD-2'],
      testsPassed: true,
    });

    const loaded = loadBaseline(baselinePath);
    expect(loaded?.mainBranch).toBe('master');
    expect(loaded?.testsPassed).toBe(true);

    expect(countNewPrIssues(['OLD-1', 'NEW-1'], loaded?.openIssueKeys)).toBe(1);
    expect(countNewPrIssues(['OLD-1', 'OLD-2'], loaded?.openIssueKeys)).toBe(0);
  });

  it('truncates long Discord report payloads safely', () => {
    const shortMsg = 'Nightshift OK';
    expect(formatDiscordSummary(shortMsg)).toBe(shortMsg);

    const longMsg = 'A'.repeat(2500);
    const formatted = formatDiscordSummary(longMsg);
    expect(formatted.length).toBeLessThanOrEqual(1900);
    expect(formatted).toContain('truncated');
  });

  it('runs scheduler waves with backoff and stops on kill switch or max waves', async () => {
    const dir = makeTempDir();
    const stateFilePath = path.join(dir, 'state.json');
    const runsDir = path.join(dir, 'runs');
    const killSwitchFile = path.join(dir, 'STOP_NIGHTSHIFT');

    expect(computeBackoffMs(1, 1000, 10000)).toBe(1000);
    expect(computeBackoffMs(3, 1000, 10000)).toBe(4000);
    expect(computeBackoffMs(10, 1000, 10000)).toBe(10000);

    let waveCalls = 0;
    let completeCalled = false;
    const maxWavesResult = await runNightshiftShift({
      shiftDurationHours: 1,
      waveIntervalMinutes: 1,
      killSwitchFile,
      dailyBudgetUsd: 5,
      maxWaves: 2,
      stateFilePath,
      runsDir,
      sleepFn: async () => undefined,
      runWave: async () => {
        waveCalls += 1;
      },
      onShiftComplete: async () => {
        completeCalled = true;
      },
    });
    expect(maxWavesResult.wavesCompleted).toBe(2);
    expect(maxWavesResult.stoppedReason).toBe('max_waves');
    expect(waveCalls).toBe(2);
    expect(completeCalled).toBe(true);

    fs.writeFileSync(killSwitchFile, 'stop', 'utf8');
    const killResult = await runNightshiftShift({
      shiftDurationHours: 1,
      waveIntervalMinutes: 1,
      killSwitchFile,
      dailyBudgetUsd: 5,
      stateFilePath,
      runsDir,
      sleepFn: async () => undefined,
      runWave: async () => {
        waveCalls += 1;
      },
    });
    expect(killResult.stoppedReason).toBe('kill_switch');
    expect(killResult.wavesCompleted).toBe(0);
  });
});
