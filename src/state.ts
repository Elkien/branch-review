import * as vscode from 'vscode';

const KEY = 'branchReview.state.v1';

export interface SuspendedInfo {
  /** Patch con le sole correzioni fatte finora; null se non ne avevi ancora fatte. */
  patch: string | null;
  fixes: number;
  at: number;
}

export interface ReviewState {
  root: string;
  originalBranch: string;
  originalHead: string;
  tempBranch: string;
  baseRef: string;
  baseCommit: string;
  startedAt: number;
  /** Stash delle modifiche che avevi in corso all'avvio; restituite a fine review. */
  autostash?: string;
  /** Presente = review in pausa: il repo e' pulito e tu sei libero di cambiare branch. */
  suspended?: SuspendedInfo;
}

export function loadState(ctx: vscode.ExtensionContext): ReviewState | undefined {
  return ctx.workspaceState.get<ReviewState>(KEY);
}

export async function saveState(ctx: vscode.ExtensionContext, state: ReviewState): Promise<void> {
  await ctx.workspaceState.update(KEY, state);
}

export async function clearState(ctx: vscode.ExtensionContext): Promise<void> {
  await ctx.workspaceState.update(KEY, undefined);
}
