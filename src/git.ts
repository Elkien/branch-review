import { execFile } from 'child_process';
import { promisify } from 'util';

const pexec = promisify(execFile);

export class GitError extends Error {
  constructor(message: string, readonly stderr: string) {
    super(message);
    this.name = 'GitError';
  }
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
  try {
    const { stdout } = await pexec('git', args, {
      cwd,
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true
    });
    return stdout;
  } catch (e: any) {
    const stderr = (e?.stderr ?? '').toString().trim();
    throw new GitError(`git ${args.join(' ')}: ${stderr || e?.message || 'unknown error'}`, stderr);
  }
}

export async function gitLine(cwd: string, ...args: string[]): Promise<string> {
  return (await git(cwd, ...args)).trim();
}

export async function tryGitLine(cwd: string, ...args: string[]): Promise<string | null> {
  try {
    return await gitLine(cwd, ...args);
  } catch {
    return null;
  }
}

export async function repoRoot(cwd: string): Promise<string | null> {
  return tryGitLine(cwd, 'rev-parse', '--show-toplevel');
}

export async function gitDir(root: string): Promise<string> {
  return gitLine(root, 'rev-parse', '--absolute-git-dir');
}

export async function currentBranch(root: string): Promise<string | null> {
  const b = await gitLine(root, 'branch', '--show-current');
  return b === '' ? null : b;
}

export async function headCommit(root: string): Promise<string> {
  return gitLine(root, 'rev-parse', 'HEAD');
}

export async function hasCommits(root: string): Promise<boolean> {
  return (await tryGitLine(root, 'rev-parse', '--verify', 'HEAD')) !== null;
}

export interface WorkingTreeState {
  tracked: string[];
  untracked: string[];
}

export async function workingTreeState(root: string): Promise<WorkingTreeState> {
  const out = await git(root, 'status', '--porcelain=v1', '--untracked-files=normal', '-z');
  const tracked: string[] = [];
  const untracked: string[] = [];
  const entries = out.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) { continue; }
    const code = entry.slice(0, 2);
    const path = entry.slice(3);
    if (code === '??') {
      untracked.push(path);
    } else {
      tracked.push(path);
      if (code[0] === 'R' || code[0] === 'C') { i++; } // a rename entry consumes the source path too
    }
  }
  return { tracked, untracked };
}

/** A half-finished merge/rebase/cherry-pick makes moving HEAD unsafe. */
export async function inProgressOperation(root: string): Promise<string | null> {
  const dir = await gitDir(root);
  const { existsSync } = await import('fs');
  const { join } = await import('path');
  const checks: Array<[string, string]> = [
    ['MERGE_HEAD', 'merge'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert'],
    ['BISECT_LOG', 'bisect'],
    ['rebase-merge', 'rebase'],
    ['rebase-apply', 'rebase']
  ];
  for (const [file, label] of checks) {
    if (existsSync(join(dir, file))) { return label; }
  }
  return null;
}

export interface BranchRef {
  name: string;
  subject: string;
  date: string;
  /** Fork point with HEAD: where this branch's work begins. */
  forkPoint: string | null;
  /** Commits on HEAD after the fork. 0 = this branch already contains you, nothing to review. */
  ahead: number;
}

/** Local branches only: the review looks at your work, not at the remote. */
export async function localBranches(root: string, head: string, limit = 40): Promise<BranchRef[]> {
  const out = await git(
    root,
    'for-each-ref',
    '--sort=-committerdate',
    `--count=${limit}`,
    '--format=%(refname:short)%09%(committerdate:short)%09%(contents:subject)',
    'refs/heads'
  );
  const rows = out
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => {
      const [name, date, ...rest] = l.split('\t');
      return { name, date: date ?? '', subject: rest.join('\t') };
    })
    .filter((b) => b.name !== head);

  return Promise.all(
    rows.map(async (b) => {
      const forkPoint = await mergeBase(root, b.name, 'HEAD');
      const ahead = forkPoint ? await countCommits(root, forkPoint, 'HEAD') : 0;
      return { ...b, forkPoint, ahead };
    })
  );
}

/**
 * Where this branch came from. Git does not record it in the graph, but HEAD's reflog does:
 * the oldest checkout entry into this branch is its creation.
 * Local and short-lived info: missing in fresh clones, expires with the reflog.
 */
export async function parentFromReflog(root: string, branch: string): Promise<string | null> {
  const out = await tryGitLine(root, 'reflog', 'show', 'HEAD', '-n', '500', '--format=%gs');
  if (!out) { return null; }
  const escaped = branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^checkout: moving from (.+) to ${escaped}$`);
  let found: string | null = null;
  for (const line of out.split('\n')) {
    const m = re.exec(line.trim());
    if (m && m[1] !== branch) { found = m[1]; } // the last match is the oldest one
  }
  return found;
}

/** Puts pending changes aside and leaves the working tree clean. */
export async function stashPush(root: string, message: string): Promise<string | null> {
  await git(root, 'stash', 'push', '--include-untracked', '-m', message);
  return tryGitLine(root, 'rev-parse', 'stash@{0}');
}

/** Position of a stash in the list, so it can be dropped after being reapplied. */
export async function stashIndexOf(root: string, sha: string): Promise<number | null> {
  const out = await tryGitLine(root, 'stash', 'list', '--format=%H');
  if (!out) { return null; }
  const idx = out.split('\n').findIndex((l) => l.trim() === sha);
  return idx >= 0 ? idx : null;
}

export async function resolveCommit(root: string, ref: string): Promise<string | null> {
  return tryGitLine(root, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
}

export async function mergeBase(root: string, a: string, b: string): Promise<string | null> {
  return tryGitLine(root, 'merge-base', a, b);
}

export async function branchExists(root: string, name: string): Promise<boolean> {
  return (await tryGitLine(root, 'rev-parse', '--verify', '--quiet', `refs/heads/${name}`)) !== null;
}

/** Paths where the working tree differs from a ref. */
export async function diffNames(root: string, ref: string): Promise<string[]> {
  const out = await git(root, 'diff', '--name-only', '-z', ref);
  return out.split('\0').filter((p) => p !== '');
}

export async function diffNamesRange(root: string, from: string, to: string): Promise<string[]> {
  const out = await git(root, 'diff', '--name-only', '-z', from, to);
  return out.split('\0').filter((p) => p !== '');
}

/** The stash VS Code creates if you accept "Stash & Checkout" during a review. */
export async function stashOfBranch(root: string, branch: string): Promise<string | null> {
  const out = await tryGitLine(root, 'stash', 'list', '--format=%H%x09%gs');
  if (!out) { return null; }
  const needle = ` on ${branch}:`.toLowerCase();
  for (const line of out.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 0) { continue; }
    const sha = line.slice(0, tab).trim();
    if (sha && line.slice(tab).toLowerCase().includes(needle)) { return sha; }
  }
  return null;
}

/** Files the branch created: they need intent-to-add or they show up as untracked. */
export async function addedFiles(root: string, from: string, to: string): Promise<string[]> {
  const out = await git(root, 'diff', '--name-only', '--diff-filter=A', '-z', from, to);
  return out.split('\0').filter((p) => p !== '');
}

export async function countCommits(root: string, from: string, to: string): Promise<number> {
  const out = await tryGitLine(root, 'rev-list', '--count', `${from}..${to}`);
  return out ? parseInt(out, 10) : 0;
}

export async function changedFileCount(root: string, from: string, to: string): Promise<number> {
  const out = await git(root, 'diff', '--name-only', `${from}`, `${to}`);
  return out.split('\n').filter((l) => l.trim() !== '').length;
}

