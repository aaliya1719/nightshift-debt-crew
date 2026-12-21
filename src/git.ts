import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface DiffStats {
  changedLines: number;
  changedFiles: number;
  files: string[];
}

async function runGit(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout.trim();
}

export async function getDefaultBranch(repoPath: string): Promise<string> {
  try {
    const ref = await runGit(['symbolic-ref', 'refs/remotes/origin/HEAD'], repoPath);
    return ref.replace('refs/remotes/origin/', '');
  } catch {
    return 'master';
  }
}

export async function createWorktree(
  repoPath: string,
  worktreePath: string,
  branchName: string,
  baseBranch?: string,
): Promise<void> {
  if (fs.existsSync(worktreePath)) {
    await removeWorktree(repoPath, worktreePath);
  }
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

  const base = baseBranch ?? (await getDefaultBranch(repoPath));
  await runGit(['fetch', 'origin', base], repoPath);

  const existingBranches = await runGit(['branch', '--list', branchName], repoPath);
  if (existingBranches.length > 0) {
    await runGit(['worktree', 'add', worktreePath, branchName], repoPath);
  } else {
    await runGit(['worktree', 'add', '-b', branchName, worktreePath, `origin/${base}`], repoPath);
  }
}

export async function removeWorktree(repoPath: string, worktreePath: string): Promise<void> {
  const nodeModulesLink = path.join(worktreePath, 'node_modules');
  try {
    if (fs.existsSync(nodeModulesLink) && fs.lstatSync(nodeModulesLink).isSymbolicLink()) {
      fs.unlinkSync(nodeModulesLink);
    }
  } catch {
    // Ignore if already removed or inaccessible
  }

  try {
    await runGit(['worktree', 'remove', '--force', worktreePath], repoPath);
  } catch {
    if (fs.existsSync(worktreePath)) {
      fs.rmSync(worktreePath, { recursive: true, force: true });
    }
  }

  try {
    await runGit(['worktree', 'prune'], repoPath);
  } catch {
    // Ignore prune errors during cleanup
  }
}

export async function getDiffStats(worktreePath: string): Promise<DiffStats> {
  const numstat = await runGit(['diff', '--numstat'], worktreePath);
  if (!numstat) {
    return { changedLines: 0, changedFiles: 0, files: [] };
  }

  let changedLines = 0;
  const files: string[] = [];
  for (const line of numstat.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const added = Number(parts[0]) || 0;
    const deleted = Number(parts[1]) || 0;
    changedLines += added + deleted;
    files.push(parts[2]);
  }

  return {
    changedLines,
    changedFiles: files.length,
    files,
  };
}

export async function getUnifiedDiff(worktreePath: string): Promise<string> {
  return runGit(['diff'], worktreePath);
}

export async function commitAndPush(
  worktreePath: string,
  branchName: string,
  commitMessage: string,
): Promise<boolean> {
  const status = await runGit(['status', '--porcelain'], worktreePath);
  if (!status) {
    return false;
  }
  await runGit(['add', '-A'], worktreePath);
  await runGit(['commit', '-m', commitMessage], worktreePath);
  await runGit(['push', '-u', 'origin', branchName, '--force-with-lease'], worktreePath);
  return true;
}
