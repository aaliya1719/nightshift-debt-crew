import fs from 'node:fs';
import path from 'node:path';
import { loadBaseline } from './baseline.js';
import type { IssueRecord, StepLogEntry } from './types.js';

export interface ReportOptions {
  stateFilePath?: string;
  runsDir?: string;
  outputPath?: string;
  baselineFilePath?: string;
}

const DISCORD_MAX_CHARS = 1900;

export function readStateRecords(stateFilePath: string): IssueRecord[] {
  if (!fs.existsSync(stateFilePath)) {
    return [];
  }
  const raw = fs.readFileSync(stateFilePath, 'utf8').trim();
  if (!raw) {
    return [];
  }
  const parsed = JSON.parse(raw) as unknown;
  return Array.isArray(parsed) ? (parsed as IssueRecord[]) : [];
}

export function readLogEntries(runsDir: string): StepLogEntry[] {
  if (!fs.existsSync(runsDir)) {
    return [];
  }
  const files = fs
    .readdirSync(runsDir)
    .filter((file) => file.endsWith('.jsonl'))
    .sort();

  const entries: StepLogEntry[] = [];
  for (const file of files) {
    const lines = fs
      .readFileSync(path.join(runsDir, file), 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0);
    for (const line of lines) {
      entries.push(JSON.parse(line) as StepLogEntry);
    }
  }
  return entries;
}

export function formatDiscordSummary(markdown: string): string {
  if (markdown.length <= DISCORD_MAX_CHARS) {
    return markdown;
  }
  return `${markdown.slice(0, DISCORD_MAX_CHARS - 40)}\n\n...(truncated; see full report.md)`;
}

export async function sendDiscordReport(webhookUrl: string, markdown: string): Promise<boolean> {
  if (!webhookUrl.trim()) {
    return false;
  }
  const payload = { content: formatDiscordSummary(markdown) };
  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return res.ok;
}

export function generateReport(options: ReportOptions = {}): string {
  const stateFilePath = path.resolve(options.stateFilePath ?? './state.json');
  const runsDir = path.resolve(options.runsDir ?? './runs');
  const outputPath = path.resolve(options.outputPath ?? './report.md');
  const baselineFilePath = path.resolve(options.baselineFilePath ?? './baseline.json');

  const issues = readStateRecords(stateFilePath);
  const logs = readLogEntries(runsDir);
  const baseline = loadBaseline(baselineFilePath);

  const accepted = issues.filter((i) => i.status === 'accepted');
  const rejected = issues.filter((i) => i.status === 'rejected');
  const escalated = issues.filter((i) => i.status === 'escalated');
  const inProgress = issues.filter(
    (i) => i.status === 'queued' || i.status === 'fixing' || i.status === 'checking',
  );
  const totalCost = issues.reduce((sum, i) => sum + (i.costUsd || 0), 0);
  const crashEvents = logs.filter((l) => l.step.toLowerCase().includes('resum'));

  const baselineLines = baseline
    ? [
        `- **Baseline branch:** \`${baseline.mainBranch}\``,
        `- **Baseline open issues:** ${baseline.openIssueCount}`,
        `- **Baseline tests passed:** ${baseline.testsPassed ? 'Yes' : 'No'}`,
        `- **Baseline captured:** \`${baseline.capturedAt}\``,
      ]
    : ['- No baseline snapshot recorded.'];

  const lines: string[] = [
    '# Nightshift Morning Report',
    '',
    `Generated: ${new Date().toISOString()}`,
    '',
    '## Summary',
    `- **Issues examined:** ${issues.length}`,
    `- **Accepted (PRs ready for review):** ${accepted.length}`,
    `- **Rejected (rolled back):** ${rejected.length}`,
    `- **Escalated (needs you):** ${escalated.length}`,
    `- **Still in progress:** ${inProgress.length}`,
    `- **Total estimated cost:** $${totalCost.toFixed(4)}`,
    `- **Crash/resume events:** ${crashEvents.length}`,
    '',
    '## Baseline Snapshot',
    ...baselineLines,
    '',
    '## Accepted Fixes',
    ...(accepted.length > 0
      ? accepted.map((i) => `- \`${i.id}\` (${i.rule}) in \`${i.file}:${i.line}\` — ${i.prUrl ?? i.branchName}`)
      : ['- None yet.']),
    '',
    '## Rejected / Rolled Back',
    ...(rejected.length > 0
      ? rejected.map((i) => `- \`${i.id}\` (${i.rule}): ${i.rejectionReason ?? 'Failed checks'}`)
      : ['- None.']),
    '',
    '## Needs You (Escalated)',
    ...(escalated.length > 0
      ? escalated.map((i) => `- \`${i.id}\` (${i.rule}) in \`${i.file}:${i.line}\` — ${i.message}`)
      : ['- None.']),
    '',
    '## Crash / Resume Events',
    ...(crashEvents.length > 0
      ? crashEvents.map((l) => `- \`${l.timestamp}\` [${l.agent}] ${l.step}`)
      : ['- None recorded.']),
    '',
    '## Recent Activity Log',
    ...(logs.length > 0
      ? logs.slice(-20).map((l) => `- \`${l.timestamp}\` [${l.agent}] ${l.step}`)
      : ['- No log entries recorded.']),
    '',
  ];

  const markdown = lines.join('\n');
  fs.writeFileSync(outputPath, markdown, 'utf8');
  return markdown;
}
