import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runAgent } from '@future-agi/omega-sdk';
import { StateManager } from '../src/state.js';
import { classifyRule, createScoutAgent } from '../src/agents/scout.js';
import { buildBranchName, buildTirionPrompt, createFixerAgent } from '../src/agents/fixer.js';
import { evaluateChecks, createCheckerAgent } from '../src/agents/checker.js';
import { generateReport } from '../src/reporter.js';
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
});
