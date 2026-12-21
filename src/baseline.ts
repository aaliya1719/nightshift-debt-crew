import fs from 'node:fs';
import path from 'node:path';
import { getDefaultBranch } from './git.js';
import { fetchOpenIssues } from './sonar.js';
import type { BaselineSnapshot } from './types.js';

export function saveBaseline(filePath: string, snapshot: BaselineSnapshot): void {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, JSON.stringify(snapshot, null, 2), 'utf8');
}

export function loadBaseline(filePath: string): BaselineSnapshot | null {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    return null;
  }
  const raw = fs.readFileSync(resolved, 'utf8').trim();
  if (!raw) {
    return null;
  }
  return JSON.parse(raw) as BaselineSnapshot;
}

export interface CaptureBaselineOptions {
  baselineFilePath: string;
  sonarHostUrl: string;
  sonarProjectKey: string;
  sonarToken?: string;
  targetRepoPath: string;
  runTests: (repoPath: string) => Promise<boolean>;
}

export async function captureBaseline(opts: CaptureBaselineOptions): Promise<BaselineSnapshot> {
  const openIssues = await fetchOpenIssues(
    opts.sonarHostUrl,
    opts.sonarProjectKey,
    opts.sonarToken,
  );
  const mainBranch = opts.targetRepoPath ? await getDefaultBranch(opts.targetRepoPath) : 'main';
  const testsPassed = opts.targetRepoPath ? await opts.runTests(opts.targetRepoPath) : false;

  const snapshot: BaselineSnapshot = {
    capturedAt: new Date().toISOString(),
    mainBranch,
    openIssueCount: openIssues.length,
    openIssueKeys: openIssues.map((issue) => issue.key),
    testsPassed,
  };

  saveBaseline(opts.baselineFilePath, snapshot);
  return snapshot;
}
