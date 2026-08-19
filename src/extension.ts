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
/** Alza il flag durante i nostri checkout, altrimenti il watcher li scambia per una fuga. */
let busy = false;

/** Lo stato salvato vale solo se il repo lo conferma: qui si decide in che modo. */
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
        '**Review in corso**',
        '',
        `- branch in review: \`${state.originalBranch}\``,
        `- base del diff: \`${state.baseRef}\``,
        `- branch volatile: \`${state.tempBranch}\``,
        '',
        'Clic per concludere, mettere in pausa o annullare.'
      ].join('\n')
    );
  } else if (mode === 'suspended') {
    const n = state.suspended?.fixes ?? 0;
    statusItem.text = `$(debug-pause) Review in pausa: ${state.originalBranch}${n > 0 ? ` (${n})` : ''}`;
    statusItem.backgroundColor = undefined;
    statusItem.tooltip = new vscode.MarkdownString(
      [
        '**Review in pausa**',
        '',
        `- branch in review: \`${state.originalBranch}\``,
        `- correzioni messe da parte: **${n}**`,
        '',
        'Sei libero di cambiare branch. Clic per riprendere.'
      ].join('\n')
    );
  } else {
    statusItem.text = `$(warning) Review fuori posto: ${state.originalBranch}`;
    statusItem.backgroundColor = tintFor('escaped')
      ? undefined
      : new vscode.ThemeColor('statusBarItem.errorBackground');
    statusItem.tooltip = new vscode.MarkdownString(
      'Non sei piu\' sul branch volatile della review. Clic per recuperare le correzioni.'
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

/** Solo la review attiva altera davvero il repo: in pausa il workbench torna normale. */
function tintFor(mode: Mode): string | null {
  const cfg = vscode.workspace.getConfiguration('branchReview');
  if (!cfg.get<boolean>('tintWorkbench')) { return null; }
  if (mode === 'active') { return cfg.get<string>('tintColor') || '#e2b203'; }
  if (mode === 'escaped') { return cfg.get<string>('tintColorEscaped') || '#c9372c'; }
  return null;
}

/** Sorveglia .git/HEAD per accorgersi subito di un cambio branch fatto da fuori. */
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
          `C'e' una review in pausa su "${state?.originalBranch}".`,
          { modal: true, detail: 'Riprendila o annullala prima di iniziarne una nuova.' },
          'Riprendi'
        );
        if (go === 'Riprendi' && state) { await run(ctx, () => resumeReview(ctx, state)); }
        return;
      }
      if (mode !== 'none') {
        vscode.window.showWarningMessage('Branch Review: c\'e\' gia\' una review in corso.');
        return;
      }
      await run(ctx, () => startReview(ctx));
    }),

    vscode.commands.registerCommand('branchReview.actions', async () => {
      const { state, mode } = await sync(ctx);
      if (!state || mode === 'none') {
        vscode.window.showInformationMessage('Branch Review: nessuna review attiva.');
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
              label: '$(debug-continue) Riprendi la review',
              detail: n > 0 ? `rimette al loro posto le ${n} correzioni messe da parte` : 'torna al diff del branch',
              value: 'resume'
            },
            { label: '$(discard) Annulla la review', detail: 'scarta le correzioni messe da parte', value: 'abort' }
          ],
          { title: `Review in pausa: ${state.originalBranch} vs ${state.baseRef}`, placeHolder: 'Cosa vuoi fare?' }
        );
        if (picked?.value === 'resume') { await run(ctx, () => resumeReview(ctx, state)); }
        else if (picked?.value === 'abort') { await run(ctx, () => abortReview(ctx, state)); }
        return;
      }

      let fixes = -1;
      try {
        fixes = await countFixes(state);
      } catch {
        // il conteggio e' solo informativo
      }
      const summary =
        fixes < 0
          ? 'applica le correzioni sul branch originale'
          : fixes === 0
            ? 'nessuna correzione: torni al branch senza modifiche'
            : `${fixes} file corretti finora, tornano sul branch originale`;

      const picked = await vscode.window.showQuickPick(
        [
          { label: '$(check-all) Finish Review & Apply Fixes', detail: summary, value: 'finish' },
          {
            label: '$(debug-pause) Metti in pausa',
            detail: 'salva le correzioni e ripulisce il repo, per cambiare branch in sicurezza',
            value: 'pause'
          },
          {
            label: '$(discard) Abort Review',
            detail: 'scarta le correzioni (una patch di backup resta salvata)',
            value: 'abort'
          }
        ],
        { title: `Review: ${state.originalBranch} vs ${state.baseRef}`, placeHolder: 'Cosa vuoi fare?' }
      );
      if (picked?.value === 'finish') { await run(ctx, () => finishReview(ctx, state)); }
      else if (picked?.value === 'pause') { await run(ctx, () => pauseReview(ctx, state)); }
      else if (picked?.value === 'abort') { await run(ctx, () => abortReview(ctx, state)); }
    }),

    vscode.commands.registerCommand('branchReview.rebase', async () => {
      const { state, mode } = await sync(ctx);
      if (mode !== 'active' || !state) {
        vscode.window.showInformationMessage('Branch Review: nessuna review attiva.');
        return;
      }
      await run(ctx, () => restartWithPicker(ctx, state));
    }),

    vscode.commands.registerCommand('branchReview.finish', async () => {
      const { state, mode } = await sync(ctx);
      if (mode !== 'active' || !state) {
        vscode.window.showInformationMessage('Branch Review: nessuna review attiva.');
        return;
      }
      await run(ctx, () => finishReview(ctx, state));
    }),

    vscode.commands.registerCommand('branchReview.pause', async () => {
      const { state, mode } = await sync(ctx);
      if (mode !== 'active' || !state) {
        vscode.window.showInformationMessage('Branch Review: nessuna review attiva da mettere in pausa.');
        return;
      }
      await run(ctx, () => pauseReview(ctx, state));
    }),

    vscode.commands.registerCommand('branchReview.resume', async () => {
      const { state, mode } = await sync(ctx);
      if (mode !== 'suspended' || !state) {
        vscode.window.showInformationMessage('Branch Review: nessuna review in pausa.');
        return;
      }
      await run(ctx, () => resumeReview(ctx, state));
    }),

    vscode.commands.registerCommand('branchReview.abort', async () => {
      const { state, mode } = await sync(ctx);
      if (mode === 'none' || !state) {
        vscode.window.showInformationMessage('Branch Review: nessuna review attiva.');
        return;
      }
      await run(ctx, () => abortReview(ctx, state));
    }),

    vscode.commands.registerCommand('branchReview.status', async () => {
      const { state, mode } = await sync(ctx);
      if (!state || mode === 'none') {
        vscode.window.showInformationMessage('Branch Review: nessuna review attiva.');
        return;
      }
      const started = new Date(state.startedAt).toLocaleString();
      const where =
        mode === 'suspended'
          ? `in pausa dal ${new Date(state.suspended!.at).toLocaleString()}, ${state.suspended!.fixes} correzioni da parte`
          : mode === 'escaped'
            ? 'fuori posto: non sei sul branch volatile'
            : 'in corso';
      vscode.window.showInformationMessage(
        `Review di "${state.originalBranch}" vs "${state.baseRef}" (base ${state.baseCommit.slice(0, 8)}), iniziata il ${started} — ${where}.`
      );
    })
  );

  void sync(ctx);
}

export function deactivate(): void {
  headWatcher?.dispose();
}
