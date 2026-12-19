import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { agent, tool, type OmegaAgent } from '@future-agi/omega-sdk';
import type { IssueRecord } from '../types.js';

const execFileAsync = promisify(execFile);

export function buildBranchName(issueId: string): string {
  const sanitized = issueId.replace(/[^a-zA-Z0-9_-]/g, '-');
  return `nightshift/${sanitized}`;
}

export function buildTirionPrompt(issue: IssueRecord): string {
  return [
    `Fix SonarQube issue ${issue.id} (${issue.rule}) in ${issue.file} near line ${issue.line}.`,
    `Message: ${issue.message}`,
    'Constraints: make the minimal safe fix, keep changes within 40 lines and 3 files, do not change unrelated logic, and run existing tests.',
  ].join(' ');
}

export async function runTirionFix(
  issue: IssueRecord,
  cwd: string,
  timeoutMs = 180_000,
): Promise<{ stdout: string; stderr: string }> {
  const prompt = buildTirionPrompt(issue);
  return execFileAsync('tirion', ['--prompt', prompt], {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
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
