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
    throw new GitError(`git ${args.join(' ')}: ${stderr || e?.message || 'errore sconosciuto'}`, stderr);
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
      if (code[0] === 'R' || code[0] === 'C') { i++; } // il rename consuma il path sorgente
    }
  }
  return { tracked, untracked };
}

/** Merge/rebase/cherry-pick a meta' impediscono di spostare HEAD in sicurezza. */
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
  /** Punto di fork con HEAD: da li' parte il lavoro di questo branch. */
  forkPoint: string | null;
  /** Commit fatti su HEAD dopo il fork. 0 = questo branch ti contiene gia', niente da rivedere. */
  ahead: number;
}

/** Solo branch locali: la review guarda il tuo lavoro, non lo stato del remoto. */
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
 * Da dove è nato questo branch. Git non lo registra nel grafo, ma il reflog di HEAD sì:
 * la voce di checkout più vecchia verso questo branch è la sua creazione.
 * Informazione locale ed effimera: manca nei cloni freschi e scade con il reflog.
 */
export async function parentFromReflog(root: string, branch: string): Promise<string | null> {
  const out = await tryGitLine(root, 'reflog', 'show', 'HEAD', '-n', '500', '--format=%gs');
  if (!out) { return null; }
  const escaped = branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^checkout: moving from (.+) to ${escaped}$`);
  let found: string | null = null;
  for (const line of out.split('\n')) {
    const m = re.exec(line.trim());
    if (m && m[1] !== branch) { found = m[1]; } // l'ultima trovata e' la piu' vecchia
  }
  return found;
}

/** Salva le modifiche pendenti da parte e lascia il working tree pulito. */
export async function stashPush(root: string, message: string): Promise<string | null> {
  await git(root, 'stash', 'push', '--include-untracked', '-m', message);
  return tryGitLine(root, 'rev-parse', 'stash@{0}');
}

/** Posizione di uno stash nella lista, per poterlo togliere dopo averlo riapplicato. */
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

/** Path in cui il working tree differisce da un ref. */
export async function diffNames(root: string, ref: string): Promise<string[]> {
  const out = await git(root, 'diff', '--name-only', '-z', ref);
  return out.split('\0').filter((p) => p !== '');
}

export async function diffNamesRange(root: string, from: string, to: string): Promise<string[]> {
  const out = await git(root, 'diff', '--name-only', '-z', from, to);
  return out.split('\0').filter((p) => p !== '');
}

/** Lo stash che VS Code crea se accetti "Stash & Checkout" mentre la review è attiva. */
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

/** File creati dal branch: vanno marcati intent-to-add per non risultare untracked. */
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

