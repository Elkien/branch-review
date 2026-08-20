# Branch Review

See **every file you touched on a branch** in one go, editable straight from the diff in the Source Control panel, then carry your fixes back onto the branch ready to commit.

This is not a pull request and it never touches the remote: it only looks at your local work.

## Flows

| | |
|---|---|
| **Start** | Works out where the branch started from, creates a scratch branch `_review/<branch>` and shows your whole diff under *Changes*. Edit and save. |
| **Finish** | Carries the fixes back onto your branch as uncommitted changes and opens the Git panel: the message is yours to write. Your development commits stay untouched. |
| **Pause / Resume** | Suspends the review leaving the repo clean so you can switch branches, then resumes with your fixes back in place. Survives a VS Code restart. |
| **Abort** | Returns to the branch and discards the fixes (a backup patch is kept anyway). |

While a review is active the status bar and title bar turn **yellow**; clicking the status bar opens the one menu holding Finish, Pause and Abort.

If you leave the scratch branch without pausing, the extension notices and recovers on its own: it saves your fixes, cleans the branch you landed on and pauses the review. It only asks when that branch holds work that did not come from the review.

## How it works, and why

- **`merge-base` with the starting branch, not its tip.** You see only your own commits, and there is never a conflict to resolve.
- **Starting point from the branch's own reflog.** `git reflog show <branch>` ends with `branch: Created from <ref>`, and that entry carries the very commit the branch was cut at: it is the one place git writes the fork down instead of leaving it to be inferred from the graph. A later rebase re-anchors the branch and shows up as `rebase ... onto <sha>`, so the newest anchor wins. HEAD's reflog is only the fallback, because a branch created without checking it out leaves no trace there. Reflogs are local and expire, so the answer is validated against HEAD and, if it does not hold up, you are asked.
- **`reset --mixed`, not `--soft`.** With files staged, VS Code opens the right-hand side of the diff read-only, so you could not edit.
- **`git add -N` on files the branch created**, otherwise they would go untracked and the final patch would delete them.
- **Fixes computed against the original commit**, not with plain `git diff`: that way they survive being staged mid-review.
- **Auto-stash** of work in progress at start, handed back when the review ends: otherwise it would blend into the diff and an Abort would wipe it.
- **Colours written to user settings**, never workspace ones: `.vscode/settings.json` would show up in the diff you are reviewing.

Safety net: your branch ref is never touched, every restore is preceded by a patch in `.git/branch-review/` and a `git stash create`, and on startup the saved state is reconciled against the real repo instead of being taken on trust.

## Install

```bash
npm install
npm run package
code --install-extension branch-review-0.1.0.vsix --force
```

Then reload the window. Alternatively: Extensions panel → `...` → *Install from VSIX...*.

Extensions all live in `~/.vscode/extensions`, but **enablement is per profile**: `--install-extension` registers it only in the current profile. For the others:

```bash
code --profile "Profile Name" --install-extension branch-review-0.1.0.vsix --force
```

To hack on it: open the folder and hit `F5` (`npm run watch` to rebuild on save).

## Settings

| Key | Default | |
|---|---|---|
| `branchReview.baseBranch` | `""` | Force the starting branch, skipping detection |
| `branchReview.alwaysAskBase` | `false` | Always ask instead of reading the reflog |
| `branchReview.tintWorkbench` | `true` | Tint status bar and title bar during a review |
| `branchReview.tintColor` | `#e2b203` | Colour of review mode |
| `branchReview.tintColorEscaped` | `#c9372c` | Colour when the review is adrift |
| `branchReview.tempBranchPrefix` | `_review/` | Prefix of the scratch branch |
| `branchReview.finishAction` | `leave` | `leave` / `commit` / `ask` |
| `branchReview.commitMessage` | `review fixes` | Message proposed when `finishAction` is `commit` |

## Limitations

- One review at a time, per workspace.
- Untracked files created during a review stay on disk but do not enter the patch.
- If the branch created new files, the *Stash & Checkout* VS Code offers fails (`Entry '...' not uptodate`): a limitation of `git stash` with intent-to-add files. Harmless, but the message does not explain the cause — use Pause.
- When recovering from an escape, a fix that made a file identical to the version on the branch you landed on would not be recognised as yours.
- The branch menu lists the 40 most recent. No recursive submodules, no multiple worktrees.

## Licence

MIT
