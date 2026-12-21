import fs from 'node:fs';
import path from 'node:path';
import { FileMemoryStore } from '@future-agi/omega-memory';
import type { IssueRecord, IssueStatus, StepLogEntry } from './types.js';

export interface StateManagerOptions {
  stateFilePath?: string;
  runsDir?: string;
  memoryFilePath?: string;
}

export class StateManager {
  private readonly stateFilePath: string;
  private readonly runsDir: string;
  private readonly memoryStore: FileMemoryStore;
  private issues: IssueRecord[] = [];

  constructor(options: StateManagerOptions = {}) {
    this.stateFilePath = path.resolve(options.stateFilePath ?? './state.json');
    this.runsDir = path.resolve(options.runsDir ?? './runs');
    const memoryPath = path.resolve(options.memoryFilePath ?? './data/omega-memory.json');

    fs.mkdirSync(path.dirname(this.stateFilePath), { recursive: true });
    fs.mkdirSync(this.runsDir, { recursive: true });
    fs.mkdirSync(path.dirname(memoryPath), { recursive: true });

    this.memoryStore = new FileMemoryStore(memoryPath);
    this.loadState();
  }

  private loadState(): void {
    if (!fs.existsSync(this.stateFilePath)) {
      this.issues = [];
      return;
    }
    const raw = fs.readFileSync(this.stateFilePath, 'utf8').trim();
    if (!raw) {
      this.issues = [];
      return;
    }
    const parsed = JSON.parse(raw) as unknown;
    this.issues = Array.isArray(parsed) ? (parsed as IssueRecord[]) : [];
  }

  saveState(): void {
    const payload = JSON.stringify(this.issues, null, 2);
    const tmpPath = `${this.stateFilePath}.tmp`;
    fs.writeFileSync(tmpPath, payload, 'utf8');
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tmpPath, this.stateFilePath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') {
          throw err;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
      }
    }
    fs.writeFileSync(this.stateFilePath, payload, 'utf8');
    fs.rmSync(tmpPath, { force: true });
  }

  async recordMemory(key: string, content: string, tags: string[] = []): Promise<void> {
    await this.memoryStore.put({
      kind: 'episodic',
      scope: 'workspace',
      content,
      importance: 0.7,
      tags: ['nightshift', key, ...tags],
    });
  }

  addLogEntry(entry: Omit<StepLogEntry, 'timestamp'> & { timestamp?: string }): void {
    const fullEntry: StepLogEntry = {
      timestamp: entry.timestamp ?? new Date().toISOString(),
      agent: entry.agent,
      issueId: entry.issueId,
      step: entry.step,
      status: entry.status,
      details: entry.details,
    };
    const datePrefix = fullEntry.timestamp.split('T')[0];
    const logFile = path.join(this.runsDir, `${datePrefix}.jsonl`);
    fs.appendFileSync(logFile, `${JSON.stringify(fullEntry)}\n`, 'utf8');
  }

  upsertIssue(record: IssueRecord): void {
    const idx = this.issues.findIndex((item) => item.id === record.id);
    if (idx >= 0) {
      this.issues[idx] = { ...record, updatedAt: new Date().toISOString() };
    } else {
      this.issues.push({ ...record, updatedAt: new Date().toISOString() });
    }
    this.saveState();
  }

  updateIssueStatus(
    issueId: string,
    status: IssueStatus,
    patch: Partial<Pick<IssueRecord, 'attempts' | 'prNumber' | 'prUrl' | 'rejectionReason' | 'costUsd'>> = {},
  ): void {
    const issue = this.issues.find((item) => item.id === issueId);
    if (!issue) {
      return;
    }
    issue.status = status;
    issue.updatedAt = new Date().toISOString();
    if (patch.attempts !== undefined) issue.attempts = patch.attempts;
    if (patch.prNumber !== undefined) issue.prNumber = patch.prNumber;
    if (patch.prUrl !== undefined) issue.prUrl = patch.prUrl;
    if (patch.rejectionReason !== undefined) issue.rejectionReason = patch.rejectionReason;
    if (patch.costUsd !== undefined) issue.costUsd = patch.costUsd;
    this.saveState();
  }

  getIssue(issueId: string): IssueRecord | undefined {
    return this.issues.find((item) => item.id === issueId);
  }

  getAllIssues(): readonly IssueRecord[] {
    return this.issues;
  }

  getResumableIssues(): IssueRecord[] {
    return this.issues.filter(
      (issue) =>
        issue.status === 'queued' ||
        issue.status === 'fixing' ||
        issue.status === 'checking',
    );
  }

  getTotalCostUsd(): number {
    return this.issues.reduce((sum, issue) => sum + (issue.costUsd || 0), 0);
  }
}
