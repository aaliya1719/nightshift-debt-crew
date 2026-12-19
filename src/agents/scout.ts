import { agent, tool, type OmegaAgent } from '@future-agi/omega-sdk';
import type { SafeRuleDecision } from '../types.js';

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
]);

const ESCALATE_KEYWORDS = ['security', 'hotspot', 'injection', 'auth', 'crypto', 'complexity'];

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
