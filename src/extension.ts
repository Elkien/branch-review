import * as vscode from 'vscode';
import * as G from './git';
import { loadState, ReviewState } from './state';
import { applyTint } from './tint';
import {
  startReview,
  finishReview,
  abortReview,
  pauseReview,
  resumeReview,
  recoverFromEscape,
  restartWithPicker,
  countFixes
} from './review';

type Mode = 'none' | 'active' | 'suspended' | 'escaped';

let statusItem: vscode.StatusBarItem;
let headWatcher: vscode.FileSystemWatcher | undefined;
let watchedRoot: string | undefined;
/** Raised during our own checkouts, or the watcher would read them as an escape. */
let busy = false;

/** Saved state only counts if the repo backs it up: this decides how. */
async function inspect(ctx: vscode.ExtensionContext): Promise<{ state?: ReviewState; mode: Mode }> {
  const state = loadState(ctx);
  if (!state) { return { mode: 'none' }; }
  if (state.suspended) { return { state, mode: 'suspended' }; }
  const branch = await G.currentBranch(state.root).catch(() => null);
  return { state, mode: branch === state.tempBranch ? 'active' : 'escaped' };
}

function updateUi(mode: Mode, state?: ReviewState): void {
  void vscode.commands.executeCommand('setContext', 'branchReview.active', mode !== 'none');

  if (mode === 'none' || !state) {
    statusItem.hide();
    return;
  }

  if (mode === 'active') {
    statusItem.text = `$(git-pull-request) Review: ${state.originalBranch} vs ${state.baseRef}`;
    statusItem.backgroundColor = tintFor('active')
      ? undefined
      : new vscode.ThemeColor('statusBarItem.warningBackground');
    statusItem.tooltip = new vscode.MarkdownString(
      [
        '**Review in progress**',
        '',
        `- branch under review: \`${state.originalBranch}\``,
        `- diff base: \`${state.baseRef}\``,
        `- scratch branch: \`${state.tempBranch}\``,
        '',
        'Click to finish, pause or abort.'
      ].join('\n')
    );
  } else if (mode === 'suspended') {
    const n = state.suspended?.fixes ?? 0;
    statusItem.text = `$(debug-pause) Review paused: ${state.originalBranch}${n > 0 ? ` (${n})` : ''}`;
    statusItem.backgroundColor = undefined;
    statusItem.tooltip = new vscode.MarkdownString(
      [
        '**Review paused**',
        '',
        `- branch under review: \`${state.originalBranch}\``,
        `- fixes set aside: **${n}**`,
        '',
        'You are free to switch branches. Click to resume.'
      ].join('\n')
    );
  } else {
    statusItem.text = `$(warning) Review adrift: ${state.originalBranch}`;
    statusItem.backgroundColor = tintFor('escaped')
      ? undefined
      : new vscode.ThemeColor('statusBarItem.errorBackground');
    statusItem.tooltip = new vscode.MarkdownString(
      'You are no longer on the review scratch branch. Click to recover your fixes.'
    );
  }
  statusItem.command = 'branchReview.actions';
  statusItem.show();
}

async function sync(ctx: vscode.ExtensionContext): Promise<{ state?: ReviewState; mode: Mode }> {
  const r = await inspect(ctx);
  updateUi(r.mode, r.state);
  if (r.mode === 'active' && r.state) { ensureWatcher(ctx, r.state.root); }
  await applyTint(ctx, tintFor(r.mode)).catch(() => undefined);
  return r;
}

/** Only an active review actually alters the repo: paused, the workbench looks normal. */
function tintFor(mode: Mode): string | null {
  const cfg = vscode.workspace.getConfiguration('branchReview');
  if (!cfg.get<boolean>('tintWorkbench')) { return null; }
  if (mode === 'active') { return cfg.get<string>('tintColor') || '#e2b203'; }
  if (mode === 'escaped') { return cfg.get<string>('tintColorEscaped') || '#c9372c'; }
  return null;
}

/** Watches .git/HEAD to catch a branch switch made outside the extension. */
function ensureWatcher(ctx: vscode.ExtensionContext, root: string): void {
  if (headWatcher && watchedRoot === root) { return; }
  headWatcher?.dispose();
  watchedRoot = root;
  void (async () => {
    const dir = await G.gitDir(root).catch(() => null);
    if (!dir || watchedRoot !== root) { return; }
    headWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(dir), 'HEAD')
    );
    const onChange = async () => {
      if (busy) { return; }
      const { state, mode } = await inspect(ctx);
      if (mode === 'escaped' && state) {
        busy = true;
        try {
          await recoverFromEscape(ctx, state);
        } finally {
          busy = false;
        }
      }
      await sync(ctx);
    };
    headWatcher.onDidChange(onChange);
    headWatcher.onDidCreate(onChange);
    ctx.subscriptions.push(headWatcher);
  })();
}

async function run(ctx: vscode.ExtensionContext, fn: () => Promise<unknown>): Promise<void> {
  busy = true;
  try {
    await fn();
  } catch (e: any) {
    vscode.window.showErrorMessage(`Branch Review: ${e?.message ?? e}`);
  } finally {
    busy = false;
  }
  await sync(ctx);
}

export function activate(ctx: vscode.ExtensionContext): void {
  statusItem = vscode.window.createStatusBarItem('branchReview.status', vscode.StatusBarAlignment.Left, 100);
  statusItem.name = 'Branch Review';
  ctx.subscriptions.push(statusItem);

  ctx.subscriptions.push(
    vscode.commands.registerCommand('branchReview.start', async () => {
      const { mode, state } = await sync(ctx);
      if (mode === 'suspended') {
        const go = await vscode.window.showWarningMessage(
          `There is a paused review on "${state?.originalBranch}".`,
          { modal: true, detail: 'Resume or abort it before starting a new one.' },
          'Resume'
        );
        if (go === 'Resume' && state) { await run(ctx, () => resumeReview(ctx, state)); }
        return;
      }
      if (mode !== 'none') {
        vscode.window.showWarningMessage('Branch Review: a review is already in progress.');
        return;
      }
      await run(ctx, () => startReview(ctx));
    }),

    vscode.commands.registerCommand('branchReview.actions', async () => {
      const { state, mode } = await sync(ctx);
      if (!state || mode === 'none') {
        vscode.window.showInformationMessage('Branch Review: no active review.');
        return;
      }

      if (mode === 'escaped') {
        await run(ctx, () => recoverFromEscape(ctx, state));
        return;
      }

      if (mode === 'suspended') {
        const n = state.suspended?.fixes ?? 0;
        const picked = await vscode.window.showQuickPick(
          [
            {
              label: '$(debug-continue) Resume review',
              detail: n > 0 ? `puts your ${n} saved ${n === 1 ? 'fix' : 'fixes'} back in place` : 'back to the branch diff',
              value: 'resume'
            },
            { label: '$(discard) Abort review', detail: 'discards the fixes set aside', value: 'abort' }
          ],
          { title: `Paused review: ${state.originalBranch} vs ${state.baseRef}`, placeHolder: 'What do you want to do?' }
        );
        if (picked?.value === 'resume') { await run(ctx, () => resumeReview(ctx, state)); }
        else if (picked?.value === 'abort') { await run(ctx, () => abortReview(ctx, state)); }
        return;
      }

      let fixes = -1;
      try {
        fixes = await countFixes(state);
      } catch {
        // the count is informational only
      }
      const summary =
        fixes < 0
          ? 'applies your fixes onto the original branch'
          : fixes === 0
            ? 'no fixes yet: you go back to the branch unchanged'
            : `${fixes} ${fixes === 1 ? 'file' : 'files'} fixed so far, moved onto the original branch`;

      const picked = await vscode.window.showQuickPick(
        [
          { label: '$(check-all) Finish Review & Apply Fixes', detail: summary, value: 'finish' },
          {
            label: '$(debug-pause) Pause review',
            detail: 'saves your fixes and cleans the repo, so you can switch branches safely',
            value: 'pause'
          },
          {
            label: '$(discard) Abort Review',
            detail: 'discards your fixes (a backup patch is kept anyway)',
            value: 'abort'
          }
        ],
        { title: `Review: ${state.originalBranch} vs ${state.baseRef}`, placeHolder: 'What do you want to do?' }
      );
      if (picked?.value === 'finish') { await run(ctx, () => finishReview(ctx, state)); }
      else if (picked?.value === 'pause') { await run(ctx, () => pauseReview(ctx, state)); }
      else if (picked?.value === 'abort') { await run(ctx, () => abortReview(ctx, state)); }
    }),

    vscode.commands.registerCommand('branchReview.rebase', async () => {
      const { state, mode } = await sync(ctx);
      if (mode !== 'active' || !state) {
        vscode.window.showInformationMessage('Branch Review: no active review.');
        return;
      }
      await run(ctx, () => restartWithPicker(ctx, state));
    }),

    vscode.commands.registerCommand('branchReview.finish', async () => {
      const { state, mode } = await sync(ctx);
      if (mode !== 'active' || !state) {
        vscode.window.showInformationMessage('Branch Review: no active review.');
        return;
      }
      await run(ctx, () => finishReview(ctx, state));
    }),

    vscode.commands.registerCommand('branchReview.pause', async () => {
      const { state, mode } = await sync(ctx);
      if (mode !== 'active' || !state) {
        vscode.window.showInformationMessage('Branch Review: no active review to pause.');
        return;
      }
      await run(ctx, () => pauseReview(ctx, state));
    }),

    vscode.commands.registerCommand('branchReview.resume', async () => {
      const { state, mode } = await sync(ctx);
      if (mode !== 'suspended' || !state) {
        vscode.window.showInformationMessage('Branch Review: no paused review.');
        return;
      }
      await run(ctx, () => resumeReview(ctx, state));
    }),

    vscode.commands.registerCommand('branchReview.abort', async () => {
      const { state, mode } = await sync(ctx);
      if (mode === 'none' || !state) {
        vscode.window.showInformationMessage('Branch Review: no active review.');
        return;
      }
      await run(ctx, () => abortReview(ctx, state));
    }),

    vscode.commands.registerCommand('branchReview.status', async () => {
      const { state, mode } = await sync(ctx);
      if (!state || mode === 'none') {
        vscode.window.showInformationMessage('Branch Review: no active review.');
        return;
      }
      const started = new Date(state.startedAt).toLocaleString();
      const where =
        mode === 'suspended'
          ? `paused since ${new Date(state.suspended!.at).toLocaleString()}, ${state.suspended!.fixes} fixes set aside`
          : mode === 'escaped'
            ? 'adrift: you are not on the scratch branch'
            : 'in progress';
      vscode.window.showInformationMessage(
        `Review of "${state.originalBranch}" vs "${state.baseRef}" (base ${state.baseCommit.slice(0, 8)}), started ${started} — ${where}.`
      );
    })
  );

  void sync(ctx);
}

export function deactivate(): void {
  headWatcher?.dispose();
}
