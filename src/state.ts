import * as vscode from 'vscode';

const KEY = 'branchReview.state.v1';

export interface SuspendedInfo {
  /** Patch holding only the fixes made so far; null if there were none yet. */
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
  /** Stash of the work in progress at start time; handed back when the review ends. */
  autostash?: string;
  /** Set = review paused: the repo is clean and you are free to switch branches. */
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
