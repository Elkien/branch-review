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
    // il pannello Git si aggiorna comunque da solo
  }
}

/** Root del repo: preferisce il file aperto, poi la cartella di workspace. */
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
    { title: 'Branch Review: scegli il repository' }
  );
  return picked?.root ?? null;
}

/** Scegli il branch da cui sei partito. Solo locali: il remoto non c'entra con questo lavoro. */
async function pickBaseBranch(root: string, currentBranch: string, lastUsed?: string): Promise<string | null> {
  const branches = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: 'Branch Review: cerco il punto di partenza...' },
    () => G.localBranches(root, currentBranch)
  );
  const configured = config().get<string>('baseBranch')?.trim();

  // il branch di partenza piu' probabile e' quello da cui ti sei staccato piu' di recente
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
      if (lastUsed && b.name === lastUsed) { tags.push('ultimo usato'); }
      if (suggested && b.name === suggested) { tags.push('punto di partenza più probabile'); }
      const work =
        !b.forkPoint
          ? 'nessuna storia in comune'
          : b.ahead === 0
            ? 'ti contiene già: non ci sarebbe nulla da rivedere'
            : `${b.ahead} ${b.ahead === 1 ? 'commit' : 'commit'} tuoi da qui`;
      return {
        label: `$(git-branch) ${b.name}`,
        description: tags.join(', '),
        detail: `${work}  ·  ultimo commit ${b.date}: ${b.subject}`,
        ref: b.name
      };
    });

  items.push({
    label: '$(edit) Inserisci un ref manualmente...',
    detail: 'Tag, commit SHA o qualsiasi revisione git',
    manual: true
  });

  const picked = await vscode.window.showQuickPick(items, {
    title: `Branch Review - da dove è partito "${currentBranch}"?`,
    placeHolder: 'Scegli il branch di partenza: vedrai tutto quello che hai fatto da lì in poi',
    matchOnDescription: true,
    matchOnDetail: true,
    ignoreFocusOut: true
  });
  if (!picked) { return null; }

  if (picked.manual) {
    const manual = await vscode.window.showInputBox({
      title: 'Branch Review - punto di partenza',
      prompt: 'Branch, tag o commit da cui è partito il tuo lavoro',
      value: suggested ?? '',
      ignoreFocusOut: true,
      validateInput: async (v) => {
        if (!v.trim()) { return 'Inserisci un ref'; }
        return (await G.resolveCommit(root, v.trim())) ? null : 'Ref non risolvibile';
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
  throw new Error('Impossibile trovare un nome libero per il branch temporaneo.');
}

/** Porta il repo in modalita' review: branch volatile, diff aggregato editabile in "Changes". */
async function enterReviewMode(root: string, tempBranch: string, baseCommit: string, head: string): Promise<void> {
  await G.git(root, 'checkout', '-b', tempBranch);
  // --mixed, non --soft: cosi' il diff finisce in "Changes" e i file si editano nel diff
  await G.git(root, 'reset', '-q', '--mixed', baseCommit);
  // senza intent-to-add i file creati dal branch tornerebbero untracked, e la patch finale li cancellerebbe
  const added = await G.addedFiles(root, baseCommit, head);
  for (let i = 0; i < added.length; i += 200) {
    await G.git(root, 'add', '-N', '--', ...added.slice(i, i + 200));
  }
}

/** Il branch di partenza secondo il reflog, tenuto solo se regge il confronto con HEAD. */
async function detectParent(root: string, branch: string): Promise<string | null> {
  const candidate = await G.parentFromReflog(root, branch).catch(() => null);
  if (!candidate || !(await G.branchExists(root, candidate))) { return null; }
  const fork = await G.mergeBase(root, candidate, 'HEAD');
  if (!fork) { return null; }
  const ahead = await G.countCommits(root, fork, 'HEAD');
  return ahead > 0 ? candidate : null;
}

function stashNote(state: ReviewState, restored: boolean): string {
  if (!state.autostash) { return ''; }
  return restored
    ? ' Le modifiche che avevi in corso sono tornate al loro posto.'
    : ` Attenzione: lo stash delle tue modifiche non si riapplica, recuperalo con: git stash apply ${state.autostash}`;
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
    vscode.window.showErrorMessage('Branch Review: nessun repository Git trovato nel workspace.');
    return null;
  }
  if (!(await G.hasCommits(root))) {
    vscode.window.showErrorMessage('Branch Review: il repository non ha ancora commit.');
    return null;
  }

  const branch = await G.currentBranch(root);
  if (!branch) {
    vscode.window.showErrorMessage('Branch Review: sei in HEAD detached. Passa su un branch prima di iniziare.');
    return null;
  }

  const pending = await G.inProgressOperation(root);
  if (pending) {
    vscode.window.showErrorMessage(`Branch Review: c'e' un ${pending} in corso. Concludilo prima di iniziare la review.`);
    return null;
  }

  // le modifiche in corso si mescolerebbero al diff del branch: le mettiamo da parte
  let autostash: string | undefined;
  const wt = await G.workingTreeState(root);
  if (wt.tracked.length > 0) {
    const choice = await vscode.window.showWarningMessage(
      `Hai ${wt.tracked.length} file con modifiche non committate.`,
      {
        modal: true,
        detail:
          'Le metto da parte in uno stash e te le restituisco a fine review, ' +
          'altrimenti si mescolerebbero al diff del branch e non le distingueresti più dalle correzioni.'
      },
      'Metti da parte e continua'
    );
    if (choice !== 'Metti da parte e continua') { return null; }
    try {
      autostash = (await G.stashPush(root, `branch-review autostash (${branch})`)) ?? undefined;
    } catch (e: any) {
      vscode.window.showErrorMessage(`Branch Review: stash fallito. ${e.message}`);
      return null;
    }
  }

  const lastUsed = ctx.workspaceState.get<string>('branchReview.lastBase');
  const configured = config().get<string>('baseBranch')?.trim();
  let baseRef: string | null = null;
  let detected = false;

  if (!forcePick && !config().get<boolean>('alwaysAskBase')) {
    baseRef = configured || (await detectParent(root, branch));
    detected = !!baseRef && !configured;
  }
  if (!baseRef) {
    baseRef = await pickBaseBranch(root, branch, lastUsed);
  }
  if (!baseRef) {
    await restoreAutostash(root, autostash);
    return null;
  }

  const baseTip = await G.resolveCommit(root, baseRef);
  if (!baseTip) {
    vscode.window.showErrorMessage(`Branch Review: ref "${baseRef}" non risolvibile.`);
    await restoreAutostash(root, autostash);
    return null;
  }

  // sempre il punto di fork, mai la punta: cosi' vedi solo il tuo lavoro e non ci sono conflitti
  const baseCommit = await G.mergeBase(root, baseTip, 'HEAD');
  if (!baseCommit) {
    vscode.window.showErrorMessage(`Branch Review: "${baseRef}" non ha storia in comune con "${branch}".`);
    await restoreAutostash(root, autostash);
    return null;
  }

  const originalHead = await G.headCommit(root);
  if (baseCommit === originalHead) {
    vscode.window.showInformationMessage(`Branch Review: "${branch}" non ha nessun commit dopo "${baseRef}".`);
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
    // rollback best-effort per non lasciare il repo a meta'
    await G.tryGitLine(root, 'checkout', '--force', branch);
    await G.tryGitLine(root, 'branch', '-D', tempBranch);
    vscode.window.showErrorMessage(`Branch Review: avvio fallito. ${e.message}`);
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

  const stashNote = autostash ? ' Le modifiche che avevi in corso tornano a fine review.' : '';
  const actions = detected ? ['Cambia punto di partenza'] : [];
  vscode.window
    .showInformationMessage(
      `Review di "${branch}": ${files} file in ${commits} commit${detected ? ` dal fork con "${baseRef}"` : ` da "${baseRef}"`}.${stashNote}`,
      ...actions
    )
    .then(async (a) => {
      if (a === 'Cambia punto di partenza') {
        await vscode.commands.executeCommand('branchReview.rebase');
      }
    });
  return state;
}

/** Riparte dallo stesso punto ma lasciandoti scegliere la base a mano. */
export async function restartWithPicker(ctx: vscode.ExtensionContext, state: ReviewState): Promise<void> {
  const patch = await captureFixes(state, 'rebase');
  await restoreOriginal(state);
  await clearState(ctx);
  if (state.autostash) {
    // lo stash torna in gioco: startReview lo rifara' da capo
    await restoreAutostash(state.root, state.autostash);
  }
  const next = await startReview(ctx, true);
  if (next && patch) {
    try {
      await G.git(state.root, 'apply', '--binary', '--whitespace=nowarn', patch);
      await refreshScm();
    } catch {
      vscode.window.showWarningMessage(`Le correzioni già fatte non si applicano sulla nuova base. Patch: ${patch}`);
    }
  }
}

async function patchFilePath(state: ReviewState, tag: string): Promise<string> {
  const dir = path.join(await G.gitDir(state.root), 'branch-review');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${tag}-${state.startedAt}.patch`);
}

/**
 * Diff verso il commit originale: cattura le correzioni anche se sono finite in stage.
 * `limitTo` serve dopo una fuga, quando il working tree e' contaminato da un altro branch.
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
 * Dopo una fuga il working tree mescola tre cose: le tue correzioni, il diff trascinato
 * e i file del branch in cui sei finito. Tue sono solo quelle che differiscono da entrambi.
 */
async function escapedFixPaths(state: ReviewState): Promise<string[]> {
  const vsOriginal = await G.diffNames(state.root, state.originalHead);
  const vsCurrent = new Set(await G.diffNames(state.root, 'HEAD'));
  return vsOriginal.filter((p) => vsCurrent.has(p));
}

/** Quante correzioni hai fatto finora, per mostrarle nel menu della barra di stato. */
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
      `Branch Review: ti aspettavo su "${state.tempBranch}" ma sei su "${onTemp ?? 'HEAD detached'}". Rimetti a posto il branch e riprova.`
    );
    return false;
  }

  // commit penzolante di sicurezza, recuperabile anche se l'apply fallisce
  const safety = await G.tryGitLine(state.root, 'stash', 'create', 'branch-review safety');
  const patch = await captureFixes(state, 'fixes');

  if (!patch) {
    await restoreOriginal(state);
    const back = await restoreAutostash(state.root, state.autostash);
    await clearState(ctx);
    await refreshScm();
    vscode.window.showInformationMessage(
      `Branch Review chiusa: nessuna correzione da riportare. Sei di nuovo su "${state.originalBranch}".` +
        stashNote(state, back)
    );
    return true;
  }

  try {
    await restoreOriginal(state);
  } catch (e: any) {
    vscode.window.showErrorMessage(
      `Branch Review: ripristino del branch fallito. ${e.message} - le correzioni sono salvate in ${patch}`
    );
    return false;
  }

  try {
    await G.git(state.root, 'apply', '--binary', '--whitespace=nowarn', patch);
  } catch {
    await clearState(ctx);
    await refreshScm();
    const hint = safety ? ` Copia di sicurezza: git stash apply ${safety}` : '';
    vscode.window
      .showErrorMessage(
        `Branch Review: le correzioni non si applicano automaticamente. Patch salvata in ${patch}.${hint}`,
        'Apri patch'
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
        { label: '$(edit) Lascia nel working tree', value: 'leave', description: 'Committi tu dal pannello Git' },
        { label: '$(git-commit) Crea subito il commit', value: 'commit', description: 'Ti chiede il messaggio' }
      ],
      { title: `Correzioni applicate su "${state.originalBranch}" - cosa ne faccio?`, ignoreFocusOut: true }
    );
    action = picked?.value ?? 'leave';
  }

  if (action === 'commit') {
    const msg = await vscode.window.showInputBox({
      title: 'Messaggio del commit di review',
      value: config().get<string>('commitMessage') ?? 'review fixes',
      ignoreFocusOut: true
    });
    if (msg) {
      await G.git(state.root, 'add', '-A');
      await G.git(state.root, 'commit', '-m', msg);
    }
  }

  const fixed = await countFixes(state).catch(() => -1);
  // dopo le correzioni, cosi' un conflitto con lo stash non le sovrascrive
  const back = await restoreAutostash(state.root, state.autostash);
  await refreshScm();
  await vscode.commands.executeCommand('workbench.view.scm');
  vscode.window.showInformationMessage(
    (action === 'commit'
      ? `Branch Review conclusa: correzioni committate su "${state.originalBranch}".`
      : `Branch Review conclusa: ${fixed < 0 ? 'le correzioni sono' : `${fixed} file`} pronti per il commit su "${state.originalBranch}".`) +
      stashNote(state, back)
  );
  return true;
}

/**
 * Mette la review in pausa lasciando il repo pulito, cosi' puoi cambiare branch senza
 * trascinarti addosso il diff. Le correzioni restano in una patch, riapplicata al resume.
 */
export async function pauseReview(ctx: vscode.ExtensionContext, state: ReviewState): Promise<boolean> {
  const fixes = await countFixes(state).catch(() => 0);
  const patch = await captureFixes(state, 'suspended');
  try {
    await restoreOriginal(state);
  } catch (e: any) {
    vscode.window.showErrorMessage(`Branch Review: impossibile mettere in pausa. ${e.message}`);
    return false;
  }
  await saveState(ctx, { ...state, suspended: { patch, fixes, at: Date.now() } });
  await refreshScm();
  vscode.window.showInformationMessage(
    fixes > 0
      ? `Review in pausa: ${fixes} correzioni messe da parte. Sei su "${state.originalBranch}" con il repo pulito.`
      : `Review in pausa. Sei su "${state.originalBranch}" con il repo pulito.`
  );
  return true;
}

export async function resumeReview(ctx: vscode.ExtensionContext, state: ReviewState): Promise<boolean> {
  const { root } = state;

  const wt = await G.workingTreeState(root);
  if (wt.tracked.length > 0) {
    vscode.window.showErrorMessage(
      `Branch Review: ci sono ${wt.tracked.length} file modificati. Committa o stasha prima di riprendere la review.`
    );
    return false;
  }
  if (!(await G.branchExists(root, state.originalBranch))) {
    vscode.window.showErrorMessage(`Branch Review: il branch "${state.originalBranch}" non esiste piu'.`);
    return false;
  }

  const tip = await G.resolveCommit(root, state.originalBranch);
  let head = state.originalHead;
  let baseCommit = state.baseCommit;

  if (tip && tip !== state.originalHead) {
    const go = await vscode.window.showWarningMessage(
      `"${state.originalBranch}" ha nuovi commit da quando hai messo in pausa.`,
      {
        modal: true,
        detail: 'Riprendo la review sullo stato aggiornato. Le correzioni messe da parte potrebbero non applicarsi tutte.'
      },
      'Riprendi'
    );
    if (go !== 'Riprendi') { return false; }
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
    vscode.window.showErrorMessage(`Branch Review: ripresa fallita. ${e.message}`);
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
        `Review ripresa, ma le correzioni messe da parte non si applicano sullo stato aggiornato. Patch: ${patch}`,
        'Apri patch'
      )
      .then((a) => {
        if (a && patch) { vscode.window.showTextDocument(vscode.Uri.file(patch)); }
      });
  } else {
    const n = state.suspended?.fixes ?? 0;
    vscode.window.showInformationMessage(
      n > 0 ? `Review ripresa con le tue ${n} correzioni.` : 'Review ripresa.'
    );
  }
  return true;
}

/**
 * Sei uscito dal branch volatile senza passare da Pause: git si porta dietro il diff del
 * branch in review. Salva le correzioni e ripulisce il working tree del branch in cui sei finito.
 */
export async function recoverFromEscape(ctx: vscode.ExtensionContext, state: ReviewState): Promise<void> {
  const where = (await G.currentBranch(state.root)) ?? 'HEAD detached';
  const stash = await G.stashOfBranch(state.root, state.tempBranch).catch(() => null);

  let patch: string | null = null;
  let fixes = 0;
  let detail: string;

  if (stash) {
    // VS Code ha stashato l'intera review: le correzioni stanno nello stash, non nel working tree
    fixes = (await G.diffNamesRange(state.root, state.originalHead, stash).catch(() => [])).length;
    patch = await captureFixes(state, 'suspended', undefined, stash);
    const idx = await G.stashIndexOf(state.root, stash);
    if (idx !== null) { await G.tryGitLine(state.root, 'stash', 'drop', `stash@{${idx}}`); }
    detail = `Le avevo trovate nello stash creato da VS Code (recuperabile comunque con: git stash apply ${stash}).`;
  } else {
    const mine = await escapedFixPaths(state).catch(() => []);
    fixes = mine.length;
    patch = await captureFixes(state, 'suspended', mine);

    // il force checkout cancella le modifiche: passa liscio solo se sono tutte trascinamento
    const fromReview = new Set(
      await G.diffNamesRange(state.root, state.baseCommit, state.originalHead).catch(() => [])
    );
    const foreign = (await G.workingTreeState(state.root).catch(() => ({ tracked: [] as string[] }))).tracked.filter(
      (p) => !fromReview.has(p)
    );
    if (foreign.length > 0) {
      const go = await vscode.window.showWarningMessage(
        `Su "${where}" ci sono ${foreign.length} file modificati che non vengono dalla review.`,
        {
          modal: true,
          detail: `Per ripulire il branch dovrei scartarli:\n${foreign.slice(0, 10).join('\n')}${foreign.length > 10 ? '\n…' : ''}`
        },
        'Scarta e recupera la review'
      );
      if (go !== 'Scarta e recupera la review') { return; }
    }

    const strays = await G.addedFiles(state.root, state.baseCommit, state.originalHead).catch(() => []);
    await G.tryGitLine(state.root, 'checkout', '--force', where);
    // i file che esistono solo nel branch in review restano untracked: sono salvi nei suoi commit
    const untracked = new Set((await G.workingTreeState(state.root).catch(() => ({ untracked: [] as string[] }))).untracked);
    for (const f of strays) {
      if (untracked.has(f)) {
        try {
          fs.rmSync(path.join(state.root, f), { force: true });
        } catch {
          // un file di troppo rimasto sul disco non e' una perdita di dati
        }
      }
    }
    detail = `"${where}" e' stato ripulito dal diff che si era portato dietro.`;
  }

  await G.tryGitLine(state.root, 'branch', '-D', state.tempBranch);
  await saveState(ctx, { ...state, suspended: { patch, fixes, at: Date.now() } });
  await refreshScm();

  vscode.window.showInformationMessage(
    `Review di "${state.originalBranch}" messa in pausa: ${fixes === 0 ? 'nessuna correzione' : `${fixes} ${fixes === 1 ? 'correzione salvata' : 'correzioni salvate'}`}. ` +
      `${detail} Riprendila dalla barra di stato.`
  );
}

export async function abortReview(ctx: vscode.ExtensionContext, state: ReviewState): Promise<boolean> {
  const confirm = await vscode.window.showWarningMessage(
    `Annullare la review e scartare le correzioni fatte su "${state.originalBranch}"?`,
    { modal: true, detail: 'Una copia delle modifiche viene comunque salvata come patch.' },
    'Annulla review'
  );
  if (confirm !== 'Annulla review') { return false; }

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
    (patch ? `Review annullata. Correzioni scartate ma salvate in ${patch}.` : 'Review annullata.') +
      stashNote(state, back)
  );
  return true;
}
