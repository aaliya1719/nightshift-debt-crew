import { agent, tool, type OmegaAgent } from '@future-agi/omega-sdk';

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
      'You are Checker. Verify every fix against tests, diff limits, and SonarQube Cloud PR Quality Gate before accepting a PR.',
    tools: [verifyTool],
  });
}
