import { agent, tool, type OmegaAgent } from '@future-agi/omega-sdk';
import { extractRelativeFile, fetchOpenIssues } from '../sonar.js';
import type { StateManager } from '../state.js';
import type { IssueRecord, SafeRuleDecision } from '../types.js';
import { buildBranchName } from './fixer.js';

const AUTO_FIX_RULES = new Set([
  'typescript:S1128', // Unused imports
  'typescript:S1481', // Unused local variables
  'typescript:S1854', // Dead stores / useless assignments
  'typescript:S1116', // Empty statements
  'typescript:S3504', // var instead of let/const
  'javascript:S1128',
  'javascript:S1481',
  'javascript:S1854',
  'javascript:S1116',
  'javascript:S3504',
  'javascript:S7773', // Prefer Number.parseInt / Number.isNaN
  'javascript:S2871', // Array.prototype.sort without compareFn
  'javascript:S6671', // Reject promises with Error objects
  'javascript:S8786', // Maintainability simplification
  'javascript:S9383', // Maintainability check
]);

const ESCALATE_KEYWORDS = ['security', 'hotspot', 'injection', 'auth', 'crypto', 'complexity', 'credential'];

export function classifyRule(rule: string, message = ''): SafeRuleDecision {
  if (AUTO_FIX_RULES.has(rule)) {
    return 'auto_fix';
  }
  const lower = `${rule} ${message}`.toLowerCase();
  if (ESCALATE_KEYWORDS.some((kw) => lower.includes(kw))) {
    return 'escalate';
  }
  if (lower.includes('unused') || lower.includes('redundant') || lower.includes('dead')) {
    return 'auto_fix';
  }
  return 'escalate';
}

export interface ScoutBatchOptions {
  sonarHostUrl: string;
  sonarProjectKey: string;
  sonarToken?: string;
  maxNewIssues?: number;
}

export async function scoutTargetRepo(
  state: StateManager,
  options: ScoutBatchOptions,
): Promise<{ queued: number; escalated: number }> {
  const openIssues = await fetchOpenIssues(
    options.sonarHostUrl,
    options.sonarProjectKey,
    options.sonarToken,
  );
  const existingIds = new Set(state.getAllIssues().map((i) => i.id));
  const maxNew = options.maxNewIssues ?? 10;

  let queued = 0;
  let escalated = 0;

  // Prefer production source files (lib/, src/) before test/ or examples/
  const sortedIssues = [...openIssues].sort((a, b) => {
    const aIsLib = a.component.includes(':lib/') || a.component.includes(':src/') ? 0 : 1;
    const bIsLib = b.component.includes(':lib/') || b.component.includes(':src/') ? 0 : 1;
    return aIsLib - bIsLib;
  });

  for (const raw of sortedIssues) {
    if (existingIds.has(raw.key)) continue;
    const file = extractRelativeFile(raw.component, options.sonarProjectKey);
    const decision = classifyRule(raw.rule, raw.message);

    if (decision === 'auto_fix' && queued >= maxNew) {
      continue;
    }

    const record: IssueRecord = {
      id: raw.key,
      rule: raw.rule,
      file,
      line: raw.line ?? 1,
      message: raw.message,
      severity: raw.severity,
      status: decision === 'auto_fix' ? 'queued' : 'escalated',
      attempts: 0,
      branchName: buildBranchName(raw.key),
      costUsd: 0,
      updatedAt: new Date().toISOString(),
    };

    state.upsertIssue(record);
    if (decision === 'auto_fix') {
      queued += 1;
    } else {
      escalated += 1;
    }
  }

  state.addLogEntry({
    agent: 'scout',
    step: `Scouted ${openIssues.length} open issues: queued ${queued}, escalated ${escalated}.`,
    status: 'info',
  });

  return { queued, escalated };
}

export function createScoutAgent(model = 'echo'): OmegaAgent {
  const classifyTool = tool({
    name: 'classify_sonar_rule',
    description: 'Classify whether a SonarQube rule is safe for automatic overnight fixing or must escalate to a human.',
    inputSchema: {
      type: 'object',
      properties: {
        rule: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['rule'],
    },
    execute: async (input) => {
      const rule = String(input.rule ?? '');
      const message = String(input.message ?? '');
      return { decision: classifyRule(rule, message) };
    },
  });

  return agent({
    id: 'scout',
    name: 'Scout',
    model,
    instructions:
      'You are Scout. Inspect open SonarQube Cloud issues, filter to safe low-risk rules using classify_sonar_rule, and queue them for Fixer.',
    tools: [classifyTool],
  });
}
