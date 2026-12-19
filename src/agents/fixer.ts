import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { agent, tool, type OmegaAgent } from '@future-agi/omega-sdk';
import { createWorktree, getDiffStats, type DiffStats } from '../git.js';
import type { IssueRecord } from '../types.js';

const execFileAsync = promisify(execFile);

export function buildBranchName(issueId: string): string {
  const sanitized = issueId.replace(/[^a-zA-Z0-9_-]/g, '-');
  return `nightshift/${sanitized}`;
}

export function buildTirionPrompt(issue: IssueRecord, feedback?: string): string {
  const lines = [
    `Fix SonarQube issue ${issue.id} (${issue.rule}) in ${issue.file} near line ${issue.line}.`,
    `Message: ${issue.message}`,
    'Constraints: make the minimal safe fix, keep changes within 40 lines and 3 files, and do not change unrelated logic. Do not run the full test suite; Checker will verify tests.',
  ];
  if (feedback) {
    lines.push(`Previous attempt failed with: ${feedback}. Address this carefully.`);
  }
  return lines.join(' ');
}

async function invokeTirion(
  prompt: string,
  cwd: string,
  timeoutSec: number,
  providerProfile: string,
  baseModel: string,
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(
    'tirion',
    [
      '--build-provider-profile',
      providerProfile,
      '--build-base-model',
      baseModel,
      '--access',
      'workspace',
      '--prompt-permission-mode',
      'auto-approve-ask',
      '--timeout',
      String(timeoutSec),
      '--prompt',
      prompt,
    ],
    {
      cwd,
      timeout: (timeoutSec + 15) * 1000,
      maxBuffer: 4 * 1024 * 1024,
    },
  );
}

export async function runTirionFix(
  issue: IssueRecord,
  cwd: string,
  timeoutMs = 180_000,
  feedback?: string,
): Promise<{ stdout: string; stderr: string }> {
  const prompt = buildTirionPrompt(issue, feedback);
  const timeoutSec = Math.max(30, Math.floor(timeoutMs / 1000));
  const primaryProfile = process.env.TIRION_PROVIDER_PROFILE ?? 'google';
  const primaryModel = process.env.TIRION_MODEL ?? 'gemini-3.5-flash-lite';

  try {
    return await invokeTirion(prompt, cwd, timeoutSec, primaryProfile, primaryModel);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const fallbackProfile = process.env.TIRION_FALLBACK_PROVIDER_PROFILE ?? 'github_copilot';
    const fallbackModel = process.env.TIRION_FALLBACK_MODEL ?? 'gpt-4.1';
    if (msg.includes('429') && fallbackProfile && fallbackProfile !== primaryProfile) {
      return invokeTirion(prompt, cwd, timeoutSec, fallbackProfile, fallbackModel);
    }
    throw err;
  }
}

export function linkNodeModulesIfPresent(repoPath: string, worktreePath: string): void {
  const srcModules = path.join(repoPath, 'node_modules');
  const destModules = path.join(worktreePath, 'node_modules');
  if (fs.existsSync(srcModules) && !fs.existsSync(destModules)) {
    fs.symlinkSync(srcModules, destModules, 'junction');
  }
}

export async function fixIssueInWorktree(
  issue: IssueRecord,
  repoPath: string,
  worktreeRoot: string,
  timeoutMs = 180_000,
): Promise<{ worktreePath: string; diff: DiffStats; stdout: string }> {
  const worktreePath = path.join(worktreeRoot, issue.id.replace(/[^a-zA-Z0-9_-]/g, '-'));
  await createWorktree(repoPath, worktreePath, issue.branchName);
  linkNodeModulesIfPresent(repoPath, worktreePath);

  const { stdout } = await runTirionFix(issue, worktreePath, timeoutMs, issue.rejectionReason);
  const diff = await getDiffStats(worktreePath);
  return { worktreePath, diff, stdout };
}

export function createFixerAgent(model = 'echo'): OmegaAgent {
  const preparePromptTool = tool({
    name: 'build_tirion_prompt',
    description: 'Build the scoped tirion --prompt instruction for a SonarQube issue.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        rule: { type: 'string' },
        file: { type: 'string' },
        line: { type: 'number' },
        message: { type: 'string' },
      },
      required: ['id', 'rule', 'file', 'line', 'message'],
    },
    execute: async (input) => {
      const record: IssueRecord = {
        id: String(input.id),
        rule: String(input.rule),
        file: String(input.file),
        line: Number(input.line),
        message: String(input.message),
        severity: 'MINOR',
        status: 'fixing',
        attempts: 1,
        branchName: buildBranchName(String(input.id)),
        costUsd: 0,
        updatedAt: new Date().toISOString(),
      };
      return {
        branchName: record.branchName,
        prompt: buildTirionPrompt(record),
      };
    },
  });

  return agent({
    id: 'fixer',
    name: 'Fixer',
    model,
    instructions:
      'You are Fixer. Hand each queued SonarQube issue to tirion --prompt on an isolated branch nightshift/<issue-key> and never touch main.',
    tools: [preparePromptTool],
  });
}
