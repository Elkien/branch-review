import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as G from './git';
import { ReviewState, saveState, clearState } from './state';

export function config() {
  return vscode.workspace.getConfiguration('branchReview');
}

async function refreshScm(): Promise<void> {
  try {
    await vscode.commands.executeCommand('git.refresh');
  } catch {
    // the Git panel refreshes on its own anyway
  }
}

/** Repo root: prefers the open file, then the workspace folder. */
export async function resolveRepoRoot(): Promise<string | null> {
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active?.scheme === 'file') {
    const root = await G.repoRoot(path.dirname(active.fsPath));
    if (root) { return root; }
  }
  const folders = vscode.workspace.workspaceFolders ?? [];
  const roots: string[] = [];
  for (const f of folders) {
    if (f.uri.scheme !== 'file') { continue; }
    const root = await G.repoRoot(f.uri.fsPath);
    if (root && !roots.includes(root)) { roots.push(root); }
  }
  if (roots.length === 0) { return null; }
  if (roots.length === 1) { return roots[0]; }
  const picked = await vscode.window.showQuickPick(
    roots.map((r) => ({ label: path.basename(r), description: r, root: r })),
    { title: 'Branch Review: pick the repository' }
  );
  return picked?.root ?? null;
}

/** Pick the branch you started from. Local only: the remote is irrelevant here. */
async function pickBaseBranch(root: string, currentBranch: string, lastUsed?: string): Promise<string | null> {
  const branches = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: 'Branch Review: looking for the starting point...' },
    () => G.localBranches(root, currentBranch)
  );
  const configured = config().get<string>('baseBranch')?.trim();

  // the likeliest starting point is the branch you forked from most recently
  const usable = branches.filter((b) => b.forkPoint && b.ahead > 0);
  const closest = usable.slice().sort((a, b) => a.ahead - b.ahead)[0]?.name;
  const suggested = configured || closest;

  const rank = (name: string): number => {
    if (lastUsed && name === lastUsed) { return 0; }
    if (suggested && name === suggested) { return 1; }
    return 2;
  };

  type Item = vscode.QuickPickItem & { ref?: string; manual?: boolean };
  const items: Item[] = branches
    .slice()
    .sort((a, b) => {
      const byRank = rank(a.name) - rank(b.name);
      if (byRank !== 0) { return byRank; }
      if (a.ahead === 0 || b.ahead === 0) { return a.ahead === 0 ? 1 : -1; }
      return a.ahead - b.ahead;
    })
    .map((b) => {
      const tags: string[] = [];
      if (lastUsed && b.name === lastUsed) { tags.push('last used'); }
      if (suggested && b.name === suggested) { tags.push('likeliest starting point'); }
      const work =
        !b.forkPoint
          ? 'no common history'
          : b.ahead === 0
            ? 'already contains you: nothing to review'
            : `${b.ahead} of your commits since here`;
      return {
        label: `$(git-branch) ${b.name}`,
        description: tags.join(', '),
        detail: `${work}  ·  last commit ${b.date}: ${b.subject}`,
        ref: b.name
      };
    });

  items.push({
    label: '$(edit) Enter a ref manually...',
    detail: 'Tag, commit SHA or any git revision',
    manual: true
  });

  const picked = await vscode.window.showQuickPick(items, {
    title: `Branch Review - where did "${currentBranch}" start from?`,
    placeHolder: 'Pick the starting branch: you will see everything you did since then',
    matchOnDescription: true,
    matchOnDetail: true,
    ignoreFocusOut: true
  });
  if (!picked) { return null; }

  if (picked.manual) {
    const manual = await vscode.window.showInputBox({
      title: 'Branch Review - starting point',
      prompt: 'Branch, tag or commit your work started from',
      value: suggested ?? '',
      ignoreFocusOut: true,
      validateInput: async (v) => {
        if (!v.trim()) { return 'Enter a ref'; }
        return (await G.resolveCommit(root, v.trim())) ? null : 'Ref cannot be resolved';
      }
    });
    return manual?.trim() || null;
  }
  return picked.ref ?? null;
}

function sanitizeBranch(name: string): string {
  return name.replace(/[^A-Za-z0-9._/-]/g, '-').replace(/\/+$/, '');
}

async function freeTempBranchName(root: string, base: string): Promise<string> {
  if (!(await G.branchExists(root, base))) { return base; }
  for (let i = 2; i < 100; i++) {
    const candidate = `${base}-${i}`;
    if (!(await G.branchExists(root, candidate))) { return candidate; }
  }
  throw new Error('Could not find a free name for the temporary branch.');
}

/** Puts the repo in review mode: scratch branch, whole diff editable under "Changes". */
async function enterReviewMode(root: string, tempBranch: string, baseCommit: string, head: string): Promise<void> {
  await G.git(root, 'checkout', '-b', tempBranch);
  // --mixed, not --soft: puts the diff under "Changes" so files stay editable
  await G.git(root, 'reset', '-q', '--mixed', baseCommit);
  // without intent-to-add the new files go untracked, and the final patch would delete them
  const added = await G.addedFiles(root, baseCommit, head);
  for (let i = 0; i < added.length; i += 200) {
    await G.git(root, 'add', '-N', '--', ...added.slice(i, i + 200));
  }
}

export interface DetectedBase {
  /** What to show and to re-resolve later: a branch name, or a sha when there is no name. */
  ref: string;
  commit: string;
}

/**
 * Where the current branch starts, without asking. The branch reflog says it outright:
 * "branch: Created from <ref>" plus the commit it was cut at.
 * When that ref still exists we go through merge-base, so a later merge from it
 * does not drag its commits into the review; otherwise the recorded commit is enough.
 */
async function detectBase(root: string, branch: string): Promise<DetectedBase | null> {
  const origin = await G.branchOrigin(root, branch).catch(() => null);

  if (origin?.from && origin.from !== 'HEAD' && (await G.refExists(root, origin.from))) {
    const viaRef = await usableBase(root, origin.from);
    if (viaRef) { return viaRef; }
  }
  if (origin && (await isUsableCommit(root, origin.commit))) {
    return { ref: origin.commit.slice(0, 8), commit: origin.commit };
  }

  // the branch reflog is gone or stale: fall back to HEAD's reflog
  const parent = await G.parentFromReflog(root, branch).catch(() => null);
  if (parent && (await G.branchExists(root, parent))) {
    return usableBase(root, parent);
  }
  return null;
}

/** A base is usable only if HEAD has commits after it. */
async function usableBase(root: string, ref: string): Promise<DetectedBase | null> {
  const fork = await G.mergeBase(root, ref, 'HEAD');
  if (!fork) { return null; }
  return (await G.countCommits(root, fork, 'HEAD')) > 0 ? { ref, commit: fork } : null;
}

async function isUsableCommit(root: string, commit: string): Promise<boolean> {
  if (!(await G.resolveCommit(root, commit))) { return false; } // rewritten away by a rebase
  if (!(await G.isAncestor(root, commit, 'HEAD'))) { return false; }
  return (await G.countCommits(root, commit, 'HEAD')) > 0;
}

function stashNote(state: ReviewState, restored: boolean): string {
  if (!state.autostash) { return ''; }
  return restored
    ? ' The work you had in progress is back in place.'
    : ` Heads up: the stash of your changes will not reapply, recover it with: git stash apply ${state.autostash}`;
}

async function restoreAutostash(root: string, sha?: string): Promise<boolean> {
  if (!sha) { return true; }
  try {
    await G.git(root, 'stash', 'apply', sha);
  } catch {
    return false;
  }
  const idx = await G.stashIndexOf(root, sha);
  if (idx !== null) { await G.tryGitLine(root, 'stash', 'drop', `stash@{${idx}}`); }
  return true;
}

export async function startReview(
  ctx: vscode.ExtensionContext,
  forcePick = false
): Promise<ReviewState | null> {
  const root = await resolveRepoRoot();
  if (!root) {
    vscode.window.showErrorMessage('Branch Review: no Git repository found in the workspace.');
    return null;
  }
  if (!(await G.hasCommits(root))) {
    vscode.window.showErrorMessage('Branch Review: the repository has no commits yet.');
    return null;
  }

  const branch = await G.currentBranch(root);
  if (!branch) {
    vscode.window.showErrorMessage('Branch Review: you are on a detached HEAD. Check out a branch first.');
    return null;
  }

  const pending = await G.inProgressOperation(root);
  if (pending) {
    vscode.window.showErrorMessage(`Branch Review: a ${pending} is in progress. Finish it before starting a review.`);
    return null;
  }

  // work in progress would blend into the branch diff, so we set it aside
  let autostash: string | undefined;
  const wt = await G.workingTreeState(root);
  if (wt.tracked.length > 0) {
    const choice = await vscode.window.showWarningMessage(
      `You have ${wt.tracked.length} files with uncommitted changes.`,
      {
        modal: true,
        detail:
          'I will stash them and hand them back when the review ends, ' +
          'otherwise they would blend into the branch diff and you could not tell them from your fixes.'
      },
      'Set aside and continue'
    );
    if (choice !== 'Set aside and continue') { return null; }
    try {
      autostash = (await G.stashPush(root, `branch-review autostash (${branch})`)) ?? undefined;
    } catch (e: any) {
      vscode.window.showErrorMessage(`Branch Review: stash failed. ${e.message}`);
      return null;
    }
  }

  const lastUsed = ctx.workspaceState.get<string>('branchReview.lastBase');
  const configured = config().get<string>('baseBranch')?.trim();
  const auto = !forcePick && !config().get<boolean>('alwaysAskBase');
  let base: DetectedBase | null = null;
  let detected = false;

  if (auto && !configured) {
    base = await detectBase(root, branch);
    detected = !!base;
  }

  if (!base) {
    const ref = auto && configured ? configured : await pickBaseBranch(root, branch, lastUsed);
    if (!ref) {
      await restoreAutostash(root, autostash);
      return null;
    }
    const tip = await G.resolveCommit(root, ref);
    if (!tip) {
      vscode.window.showErrorMessage(`Branch Review: ref "${ref}" cannot be resolved.`);
      await restoreAutostash(root, autostash);
      return null;
    }
    // always the fork point, never the tip: you see only your work and never hit a conflict
    const fork = await G.mergeBase(root, tip, 'HEAD');
    if (!fork) {
      vscode.window.showErrorMessage(`Branch Review: "${ref}" has no common history with "${branch}".`);
      await restoreAutostash(root, autostash);
      return null;
    }
    base = { ref, commit: fork };
  }

  const { ref: baseRef, commit: baseCommit } = base;

  const originalHead = await G.headCommit(root);
  if (baseCommit === originalHead) {
    vscode.window.showInformationMessage(`Branch Review: "${branch}" has no commits after "${baseRef}".`);
    await restoreAutostash(root, autostash);
    return null;
  }

  const files = await G.changedFileCount(root, baseCommit, originalHead);
  const commits = await G.countCommits(root, baseCommit, originalHead);

  const prefix = config().get<string>('tempBranchPrefix') ?? '_review/';
  const tempBranch = await freeTempBranchName(root, sanitizeBranch(`${prefix}${branch}`));

  try {
    await enterReviewMode(root, tempBranch, baseCommit, originalHead);
  } catch (e: any) {
    // best-effort rollback so the repo is not left half-done
    await G.tryGitLine(root, 'checkout', '--force', branch);
    await G.tryGitLine(root, 'branch', '-D', tempBranch);
    vscode.window.showErrorMessage(`Branch Review: could not start. ${e.message}`);
    await restoreAutostash(root, autostash);
    return null;
  }

  const state: ReviewState = {
    root,
    originalBranch: branch,
    originalHead,
    tempBranch,
    baseRef,
    baseCommit,
    startedAt: Date.now(),
    autostash
  };
  await saveState(ctx, state);
  await ctx.workspaceState.update('branchReview.lastBase', baseRef);
  await refreshScm();
  await vscode.commands.executeCommand('workbench.view.scm');

  const stashNote = autostash ? ' Your work in progress comes back when the review ends.' : '';
  const actions = detected ? ['Change starting point'] : [];
  vscode.window
    .showInformationMessage(
      `Reviewing "${branch}": ${files} files across ${commits} commits since ${detected ? `the fork with "${baseRef}"` : `"${baseRef}"`}.${stashNote}`,
      ...actions
    )
    .then(async (a) => {
      if (a === 'Change starting point') {
        await vscode.commands.executeCommand('branchReview.rebase');
      }
    });
  return state;
}

/** Restarts from the same place, but letting you pick the base by hand. */
export async function restartWithPicker(ctx: vscode.ExtensionContext, state: ReviewState): Promise<void> {
  const patch = await captureFixes(state, 'rebase');
  await restoreOriginal(state);
  await clearState(ctx);
  if (state.autostash) {
    // the stash goes back in play: startReview will redo it from scratch
    await restoreAutostash(state.root, state.autostash);
  }
  const next = await startReview(ctx, true);
  if (next && patch) {
    try {
      await G.git(state.root, 'apply', '--binary', '--whitespace=nowarn', patch);
      await refreshScm();
    } catch {
      vscode.window.showWarningMessage(`The fixes you already made do not apply on the new base. Patch: ${patch}`);
    }
  }
}

async function patchFilePath(state: ReviewState, tag: string): Promise<string> {
  const dir = path.join(await G.gitDir(state.root), 'branch-review');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${tag}-${state.startedAt}.patch`);
}

/**
 * Diff against the original commit: catches your fixes even if they were staged.
 * `limitTo` is for after an escape, when the working tree is polluted by another branch.
 */
async function captureFixes(
  state: ReviewState,
  tag: string,
  limitTo?: string[],
  toRef?: string
): Promise<string | null> {
  if (limitTo && limitTo.length === 0) { return null; }
  const file = await patchFilePath(state, tag);
  const args = ['diff', '--binary', `--output=${file}`, state.originalHead];
  if (toRef) { args.push(toRef); }
  if (limitTo) { args.push('--', ...limitTo); }
  await G.git(state.root, ...args);
  const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
  return size > 0 ? file : null;
}

/**
 * After an escape the working tree mixes three things: your fixes, the carried-over diff
 * and the files of the branch you landed on. Only what differs from both is yours.
 */
async function escapedFixPaths(state: ReviewState): Promise<string[]> {
  const vsOriginal = await G.diffNames(state.root, state.originalHead);
  const vsCurrent = new Set(await G.diffNames(state.root, 'HEAD'));
  return vsOriginal.filter((p) => vsCurrent.has(p));
}

/** How many fixes so far, to show them in the status bar menu. */
export async function countFixes(state: ReviewState): Promise<number> {
  const out = await G.git(state.root, 'diff', '--name-only', state.originalHead);
  return out.split('\n').filter((l) => l.trim() !== '').length;
}

async function restoreOriginal(state: ReviewState): Promise<void> {
  await G.git(state.root, 'checkout', '--force', state.originalBranch);
  await G.tryGitLine(state.root, 'branch', '-D', state.tempBranch);
}

export async function finishReview(ctx: vscode.ExtensionContext, state: ReviewState): Promise<boolean> {
  const onTemp = await G.currentBranch(state.root);
  if (onTemp !== state.tempBranch) {
    vscode.window.showErrorMessage(
      `Branch Review: expected you on "${state.tempBranch}" but you are on "${onTemp ?? 'a detached HEAD'}". Get back there and retry.`
    );
    return false;
  }

  // dangling safety commit, recoverable even if the apply fails
  const safety = await G.tryGitLine(state.root, 'stash', 'create', 'branch-review safety');
  const patch = await captureFixes(state, 'fixes');

  if (!patch) {
    await restoreOriginal(state);
    const back = await restoreAutostash(state.root, state.autostash);
    await clearState(ctx);
    await refreshScm();
    vscode.window.showInformationMessage(
      `Branch Review closed: no fixes to carry over. You are back on "${state.originalBranch}".` +
        stashNote(state, back)
    );
    return true;
  }

  try {
    await restoreOriginal(state);
  } catch (e: any) {
    vscode.window.showErrorMessage(
      `Branch Review: could not restore the branch. ${e.message} - your fixes are saved in ${patch}`
    );
    return false;
  }

  try {
    await G.git(state.root, 'apply', '--binary', '--whitespace=nowarn', patch);
  } catch {
    await clearState(ctx);
    await refreshScm();
    const hint = safety ? ` Backup copy: git stash apply ${safety}` : '';
    vscode.window
      .showErrorMessage(
        `Branch Review: your fixes do not apply automatically. Patch saved in ${patch}.${hint}`,
        'Open patch'
      )
      .then((a) => {
        if (a) { vscode.window.showTextDocument(vscode.Uri.file(patch)); }
      });
    return false;
  }

  await clearState(ctx);
  await refreshScm();

  let action = config().get<string>('finishAction') ?? 'leave';
  if (action === 'ask') {
    const picked = await vscode.window.showQuickPick(
      [
        { label: '$(edit) Leave in the working tree', value: 'leave', description: 'You commit from the Git panel' },
        { label: '$(git-commit) Commit them now', value: 'commit', description: 'Asks you for the message' }
      ],
      { title: `Fixes applied on "${state.originalBranch}" - what do I do with them?`, ignoreFocusOut: true }
    );
    action = picked?.value ?? 'leave';
  }

  if (action === 'commit') {
    const msg = await vscode.window.showInputBox({
      title: 'Review commit message',
      value: config().get<string>('commitMessage') ?? 'review fixes',
      ignoreFocusOut: true
    });
    if (msg) {
      await G.git(state.root, 'add', '-A');
      await G.git(state.root, 'commit', '-m', msg);
    }
  }

  const fixed = await countFixes(state).catch(() => -1);
  // after the fixes, so a clash with the stash cannot overwrite them
  const back = await restoreAutostash(state.root, state.autostash);
  await refreshScm();
  await vscode.commands.executeCommand('workbench.view.scm');
  vscode.window.showInformationMessage(
    (action === 'commit'
      ? `Branch Review done: fixes committed on "${state.originalBranch}".`
      : `Branch Review done: ${fixed < 0 ? 'your fixes are' : `${fixed} files`} ready to commit on "${state.originalBranch}".`) +
      stashNote(state, back)
  );
  return true;
}

/**
 * Pauses the review leaving the repo clean, so you can switch branches without
 * dragging the diff along. Fixes stay in a patch, reapplied on resume.
 */
export async function pauseReview(ctx: vscode.ExtensionContext, state: ReviewState): Promise<boolean> {
  const fixes = await countFixes(state).catch(() => 0);
  const patch = await captureFixes(state, 'suspended');
  try {
    await restoreOriginal(state);
  } catch (e: any) {
    vscode.window.showErrorMessage(`Branch Review: could not pause. ${e.message}`);
    return false;
  }
  await saveState(ctx, { ...state, suspended: { patch, fixes, at: Date.now() } });
  await refreshScm();
  vscode.window.showInformationMessage(
    fixes > 0
      ? `Review paused: ${fixes} fixes set aside. You are on "${state.originalBranch}" with a clean repo.`
      : `Review paused. You are on "${state.originalBranch}" with a clean repo.`
  );
  return true;
}

export async function resumeReview(ctx: vscode.ExtensionContext, state: ReviewState): Promise<boolean> {
  const { root } = state;

  const wt = await G.workingTreeState(root);
  if (wt.tracked.length > 0) {
    vscode.window.showErrorMessage(
      `Branch Review: ${wt.tracked.length} files are modified. Commit or stash them before resuming.`
    );
    return false;
  }
  if (!(await G.branchExists(root, state.originalBranch))) {
    vscode.window.showErrorMessage(`Branch Review: branch "${state.originalBranch}" no longer exists.`);
    return false;
  }

  const tip = await G.resolveCommit(root, state.originalBranch);
  let head = state.originalHead;
  let baseCommit = state.baseCommit;

  if (tip && tip !== state.originalHead) {
    const go = await vscode.window.showWarningMessage(
      `"${state.originalBranch}" has new commits since you paused.`,
      {
        modal: true,
        detail: 'I will resume on the updated state. The fixes set aside may not all apply.'
      },
      'Resume'
    );
    if (go !== 'Resume') { return false; }
    head = tip;
    const mb = await G.mergeBase(root, state.baseRef, tip);
    if (mb) { baseCommit = mb; }
  }

  const tempBranch = await freeTempBranchName(root, state.tempBranch);
  try {
    await G.git(root, 'checkout', state.originalBranch);
    await enterReviewMode(root, tempBranch, baseCommit, head);
  } catch (e: any) {
    await G.tryGitLine(root, 'checkout', '--force', state.originalBranch);
    await G.tryGitLine(root, 'branch', '-D', tempBranch);
    vscode.window.showErrorMessage(`Branch Review: could not resume. ${e.message}`);
    return false;
  }

  const patch = state.suspended?.patch;
  let applied = true;
  if (patch && fs.existsSync(patch)) {
    try {
      await G.git(root, 'apply', '--binary', '--whitespace=nowarn', patch);
    } catch {
      applied = false;
    }
  }

  await saveState(ctx, {
    ...state,
    tempBranch,
    originalHead: head,
    baseCommit,
    suspended: undefined
  });
  await refreshScm();
  await vscode.commands.executeCommand('workbench.view.scm');

  if (!applied) {
    vscode.window
      .showErrorMessage(
        `Review resumed, but the fixes set aside do not apply on the updated state. Patch: ${patch}`,
        'Open patch'
      )
      .then((a) => {
        if (a && patch) { vscode.window.showTextDocument(vscode.Uri.file(patch)); }
      });
  } else {
    const n = state.suspended?.fixes ?? 0;
    vscode.window.showInformationMessage(
      n > 0 ? `Review resumed with your ${n} fixes.` : 'Review resumed.'
    );
  }
  return true;
}

/**
 * You left the scratch branch without pausing: git carries the review diff along.
 * Saves your fixes and cleans the working tree of the branch you landed on.
 */
export async function recoverFromEscape(ctx: vscode.ExtensionContext, state: ReviewState): Promise<void> {
  const where = (await G.currentBranch(state.root)) ?? 'HEAD detached';
  const stash = await G.stashOfBranch(state.root, state.tempBranch).catch(() => null);

  let patch: string | null = null;
  let fixes = 0;
  let detail: string;

  if (stash) {
    // VS Code stashed the whole review: the fixes are in the stash, not in the working tree
    fixes = (await G.diffNamesRange(state.root, state.originalHead, stash).catch(() => [])).length;
    patch = await captureFixes(state, 'suspended', undefined, stash);
    const idx = await G.stashIndexOf(state.root, stash);
    if (idx !== null) { await G.tryGitLine(state.root, 'stash', 'drop', `stash@{${idx}}`); }
    detail = `They were in the stash VS Code created (still recoverable with: git stash apply ${stash}).`;
  } else {
    const mine = await escapedFixPaths(state).catch(() => []);
    fixes = mine.length;
    patch = await captureFixes(state, 'suspended', mine);

    // the force checkout wipes changes: only safe when they are all carried-over diff
    const fromReview = new Set(
      await G.diffNamesRange(state.root, state.baseCommit, state.originalHead).catch(() => [])
    );
    const foreign = (await G.workingTreeState(state.root).catch(() => ({ tracked: [] as string[] }))).tracked.filter(
      (p) => !fromReview.has(p)
    );
    if (foreign.length > 0) {
      const go = await vscode.window.showWarningMessage(
        `"${where}" has ${foreign.length} modified files that do not come from the review.`,
        {
          modal: true,
          detail: `Cleaning the branch means discarding them:\n${foreign.slice(0, 10).join('\n')}${foreign.length > 10 ? '\n…' : ''}`
        },
        'Discard and recover the review'
      );
      if (go !== 'Discard and recover the review') { return; }
    }

    const strays = await G.addedFiles(state.root, state.baseCommit, state.originalHead).catch(() => []);
    await G.tryGitLine(state.root, 'checkout', '--force', where);
    // files that exist only on the branch under review stay untracked: they are safe in its commits
    const untracked = new Set((await G.workingTreeState(state.root).catch(() => ({ untracked: [] as string[] }))).untracked);
    for (const f of strays) {
      if (untracked.has(f)) {
        try {
          fs.rmSync(path.join(state.root, f), { force: true });
        } catch {
          // one leftover file on disk is not data loss
        }
      }
    }
    detail = `"${where}" has been cleaned of the diff it carried along.`;
  }

  await G.tryGitLine(state.root, 'branch', '-D', state.tempBranch);
  await saveState(ctx, { ...state, suspended: { patch, fixes, at: Date.now() } });
  await refreshScm();

  vscode.window.showInformationMessage(
    `Review of "${state.originalBranch}" paused: ${fixes === 0 ? 'no fixes' : `${fixes} ${fixes === 1 ? 'fix' : 'fixes'} saved`}. ` +
      `${detail} Resume it from the status bar.`
  );
}

export async function abortReview(ctx: vscode.ExtensionContext, state: ReviewState): Promise<boolean> {
  const confirm = await vscode.window.showWarningMessage(
    `Abort the review and discard the fixes made on "${state.originalBranch}"?`,
    { modal: true, detail: 'A copy of the changes is saved as a patch anyway.' },
    'Abort review'
  );
  if (confirm !== 'Abort review') { return false; }

  let patch: string | null = null;
  const onTemp = await G.currentBranch(state.root);
  if (onTemp === state.tempBranch) {
    patch = await captureFixes(state, 'aborted');
    await restoreOriginal(state);
  }
  const back = await restoreAutostash(state.root, state.autostash);
  await clearState(ctx);
  await refreshScm();
  vscode.window.showInformationMessage(
    (patch ? `Review aborted. Fixes discarded but saved in ${patch}.` : 'Review aborted.') +
      stashNote(state, back)
  );
  return true;
}
