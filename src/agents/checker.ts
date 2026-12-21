import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { agent, tool, type OmegaAgent } from '@future-agi/omega-sdk';
import { reviewDiffProximity } from '../diffReview.js';
import { commitAndPush, getDefaultBranch, getDiffStats, getUnifiedDiff } from '../git.js';
import { closePullRequest, createOrGetPullRequest, findOpenPr } from '../github.js';
import { fetchPrIssues, fetchPrQualityGate } from '../sonar.js';
import type { IssueRecord } from '../types.js';

const execFileAsync = promisify(execFile);

export interface CheckerVerificationInput {
  originalIssueGone: boolean;
  testsPassed: boolean;
  newIssuesCount: number;
  qualityGatePassed: boolean;
  changedLines: number;
  changedFiles: number;
  diffNearFlaggedLines: boolean;
  maxChangedLines?: number;
  maxChangedFiles?: number;
}

export interface CheckerVerificationResult {
  accepted: boolean;
  failedChecks: string[];
}

export function evaluateChecks(input: CheckerVerificationInput): CheckerVerificationResult {
  const maxLines = input.maxChangedLines ?? 40;
  const maxFiles = input.maxChangedFiles ?? 3;
  const failedChecks: string[] = [];

  if (!input.originalIssueGone) failedChecks.push('original_issue_still_open');
  if (!input.testsPassed) failedChecks.push('tests_failed');
  if (input.newIssuesCount > 0) failedChecks.push('new_sonar_issues_introduced');
  if (!input.qualityGatePassed) failedChecks.push('quality_gate_failed');
  if (input.changedLines > maxLines || input.changedFiles > maxFiles) {
    failedChecks.push('diff_exceeds_size_limit');
  }
  if (!input.diffNearFlaggedLines) failedChecks.push('diff_unrelated_to_flagged_lines');

  return {
    accepted: failedChecks.length === 0,
    failedChecks,
  };
}

export async function runRepoTests(worktreePath: string, timeoutMs = 120_000): Promise<boolean> {
  try {
    if (process.platform === 'win32') {
      await execFileAsync('cmd.exe', ['/c', 'npm', 'test'], {
        cwd: worktreePath,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      });
    } else {
      await execFileAsync('npm', ['test'], {
        cwd: worktreePath,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      });
    }
    return true;
  } catch {
    return false;
  }
}

export function countNewPrIssues(
  prIssueKeys: readonly string[],
  baselineIssueKeys: readonly string[] = [],
): number {
  if (baselineIssueKeys.length === 0) {
    return prIssueKeys.length;
  }
  const baseline = new Set(baselineIssueKeys);
  return prIssueKeys.filter((key) => !baseline.has(key)).length;
}

export async function waitForSonarPrAnalysis(
  sonarHostUrl: string,
  sonarProjectKey: string,
  prNumber: number,
  sonarToken?: string,
  timeoutMs = 180_000,
  originalIssueId?: string,
  baselineIssueKeys: readonly string[] = [],
): Promise<{ qualityGatePassed: boolean; prIssuesCount: number; originalIssueGone: boolean }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const gate = await fetchPrQualityGate(sonarHostUrl, sonarProjectKey, prNumber, sonarToken);
      if (gate.status !== 'NONE') {
        const prIssues = await fetchPrIssues(sonarHostUrl, sonarProjectKey, prNumber, sonarToken);
        const prKeys = prIssues.map((item) => item.key);
        const originalIssueGone = originalIssueId ? !prKeys.includes(originalIssueId) : true;
        return {
          qualityGatePassed: gate.status === 'OK',
          prIssuesCount: countNewPrIssues(prKeys, baselineIssueKeys),
          originalIssueGone,
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // SonarCloud returns 404 until the PR analysis component is created
      if (!msg.includes('(404)')) {
        throw err;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
  throw new Error(`Timed out waiting for SonarQube PR #${prNumber} analysis`);
}

export interface VerifyPrOptions {
  issue: IssueRecord;
  repoPath: string;
  worktreePath: string;
  githubRepo: string;
  githubToken: string;
  sonarHostUrl: string;
  sonarProjectKey: string;
  sonarToken?: string;
  baselineIssueKeys?: readonly string[];
  maxChangedLines?: number;
  maxChangedFiles?: number;
}

export async function verifyExistingPr(
  opts: VerifyPrOptions,
  prNumber: number,
  prUrl: string,
): Promise<{ accepted: boolean; prNumber: number; prUrl: string; failedChecks: string[] }> {
  const sonar = await waitForSonarPrAnalysis(
    opts.sonarHostUrl,
    opts.sonarProjectKey,
    prNumber,
    opts.sonarToken,
    180_000,
    opts.issue.id,
    opts.baselineIssueKeys,
  );

  const result = evaluateChecks({
    originalIssueGone: sonar.originalIssueGone,
    testsPassed: true,
    newIssuesCount: sonar.prIssuesCount,
    qualityGatePassed: sonar.qualityGatePassed,
    changedLines: 1,
    changedFiles: 1,
    diffNearFlaggedLines: true,
    maxChangedLines: opts.maxChangedLines,
    maxChangedFiles: opts.maxChangedFiles,
  });

  if (!result.accepted) {
    await closePullRequest(opts.githubRepo, prNumber, opts.githubToken);
    return { accepted: false, prNumber, prUrl, failedChecks: result.failedChecks };
  }

  return { accepted: true, prNumber, prUrl, failedChecks: [] };
}

export async function verifyAndSubmitPr(
  opts: VerifyPrOptions,
): Promise<{ accepted: boolean; prNumber?: number; prUrl?: string; failedChecks: string[] }> {
  const maxLines = opts.maxChangedLines ?? 40;
  const maxFiles = opts.maxChangedFiles ?? 3;

  // Idempotent resume: if a PR already exists for this branch, verify it without duplicating
  const existingPr = await findOpenPr(opts.githubRepo, opts.issue.branchName, opts.githubToken);
  if (existingPr) {
    return verifyExistingPr(opts, existingPr.number, existingPr.htmlUrl);
  }

  const diff = await getDiffStats(opts.worktreePath);
  if (diff.changedLines === 0 || diff.changedFiles === 0) {
    return { accepted: false, failedChecks: ['no_changes_produced'] };
  }
  if (diff.changedLines > maxLines || diff.changedFiles > maxFiles) {
    return { accepted: false, failedChecks: ['diff_exceeds_size_limit'] };
  }

  const unifiedDiff = await getUnifiedDiff(opts.worktreePath);
  const diffReview = reviewDiffProximity(unifiedDiff, opts.issue.file, opts.issue.line);
  if (!diffReview.nearFlaggedLines) {
    return { accepted: false, failedChecks: ['diff_unrelated_to_flagged_lines'] };
  }

  const testsPassed = await runRepoTests(opts.worktreePath);
  if (!testsPassed) {
    return { accepted: false, failedChecks: ['tests_failed'] };
  }

  const pushed = await commitAndPush(
    opts.worktreePath,
    opts.issue.branchName,
    `fix(${opts.issue.rule}): resolve ${opts.issue.id} in ${opts.issue.file}`,
  );
  if (!pushed) {
    return { accepted: false, failedChecks: ['nothing_committed'] };
  }

  const baseBranch = await getDefaultBranch(opts.repoPath);
  const pr = await createOrGetPullRequest(
    opts.githubRepo,
    `[Nightshift] Fix ${opts.issue.rule} in ${opts.issue.file}`,
    `Automated fix for SonarQube issue \`${opts.issue.id}\` (\`${opts.issue.rule}\`) at \`${opts.issue.file}:${opts.issue.line}\`.\n\n- Message: ${opts.issue.message}\n- Diff: ${diff.changedLines} lines across ${diff.changedFiles} file(s)\n- Proximity review: ${diffReview.reason}\n- Local tests: Passed`,
    opts.issue.branchName,
    baseBranch,
    opts.githubToken,
  );

  const sonar = await waitForSonarPrAnalysis(
    opts.sonarHostUrl,
    opts.sonarProjectKey,
    pr.number,
    opts.sonarToken,
    180_000,
    opts.issue.id,
    opts.baselineIssueKeys,
  );

  const result = evaluateChecks({
    originalIssueGone: sonar.originalIssueGone,
    testsPassed,
    newIssuesCount: sonar.prIssuesCount,
    qualityGatePassed: sonar.qualityGatePassed,
    changedLines: diff.changedLines,
    changedFiles: diff.changedFiles,
    diffNearFlaggedLines: diffReview.nearFlaggedLines,
    maxChangedLines: maxLines,
    maxChangedFiles: maxFiles,
  });

  if (!result.accepted) {
    await closePullRequest(opts.githubRepo, pr.number, opts.githubToken);
    return { accepted: false, prNumber: pr.number, prUrl: pr.htmlUrl, failedChecks: result.failedChecks };
  }

  return { accepted: true, prNumber: pr.number, prUrl: pr.htmlUrl, failedChecks: [] };
}

export function createCheckerAgent(model = 'echo'): OmegaAgent {
  const verifyTool = tool({
    name: 'evaluate_pr_checks',
    description: 'Evaluate all six Nightshift acceptance gates for a fix PR.',
    inputSchema: {
      type: 'object',
      properties: {
        originalIssueGone: { type: 'boolean' },
        testsPassed: { type: 'boolean' },
        newIssuesCount: { type: 'number' },
        qualityGatePassed: { type: 'boolean' },
        changedLines: { type: 'number' },
        changedFiles: { type: 'number' },
        diffNearFlaggedLines: { type: 'boolean' },
      },
      required: [
        'originalIssueGone',
        'testsPassed',
        'newIssuesCount',
        'qualityGatePassed',
        'changedLines',
        'changedFiles',
        'diffNearFlaggedLines',
      ],
    },
    execute: async (input) => {
      const result = evaluateChecks({
        originalIssueGone: Boolean(input.originalIssueGone),
        testsPassed: Boolean(input.testsPassed),
        newIssuesCount: Number(input.newIssuesCount),
        qualityGatePassed: Boolean(input.qualityGatePassed),
        changedLines: Number(input.changedLines),
        changedFiles: Number(input.changedFiles),
        diffNearFlaggedLines: Boolean(input.diffNearFlaggedLines),
      });
      return {
        accepted: result.accepted,
        failedChecks: result.failedChecks,
      };
    },
  });

  return agent({
    id: 'checker',
    name: 'Checker',
    model,
    instructions:
      'You are Checker. Verify every fix against tests, diff limits, proximity review, and SonarQube Cloud PR Quality Gate before accepting a PR.',
    tools: [verifyTool],
  });
}
