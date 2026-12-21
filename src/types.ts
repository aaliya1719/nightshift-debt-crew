export type IssueStatus =
  | 'queued'
  | 'fixing'
  | 'checking'
  | 'accepted'
  | 'rejected'
  | 'escalated';

export type SafeRuleDecision = 'auto_fix' | 'escalate';

export interface IssueRecord {
  id: string;
  rule: string;
  file: string;
  line: number;
  message: string;
  severity: string;
  status: IssueStatus;
  attempts: number;
  branchName: string;
  costUsd: number;
  prNumber?: number;
  prUrl?: string;
  rejectionReason?: string;
  updatedAt: string;
}

export interface BaselineSnapshot {
  capturedAt: string;
  mainBranch: string;
  openIssueCount: number;
  openIssueKeys: string[];
  testsPassed: boolean;
}

export interface NightshiftConfig {
  sonarHostUrl: string;
  sonarToken: string;
  sonarProjectKey: string;
  targetRepoPath: string;
  githubToken: string;
  githubRepo: string;
  stateFilePath: string;
  runsDir: string;
  memoryDir: string;
  killSwitchFile: string;
  baselineFilePath: string;
  maxChangedLines: number;
  maxChangedFiles: number;
  maxAttemptsPerIssue: number;
  dailyBudgetUsd: number;
  scoutModel: string;
  checkerModel: string;
  waveIntervalMinutes: number;
  shiftDurationHours: number;
  discordWebhookUrl?: string;
}

export interface StepLogEntry {
  timestamp: string;
  agent: 'scout' | 'fixer' | 'checker' | 'reporter' | 'system';
  issueId?: string;
  step: string;
  status: 'info' | 'warn' | 'error' | 'success';
  details?: Record<string, unknown>;
}
