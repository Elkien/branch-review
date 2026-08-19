# Changelog

All notable changes to Branch Review.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [semantic versioning](https://semver.org/).

## [0.1.0]

First release.

### Added

- **Start Interactive Review**: shows every file the branch touched under *Changes*,
  editable straight from the diff, via a scratch branch reset onto the fork point.
- **Starting branch detection** from HEAD's reflog, falling back to a manual pick:
  the menu lists local branches ordered by nearest fork point.
- **Finish Review & Apply Fixes**: carries the fixes back onto the original branch as
  uncommitted changes, leaving the development commits untouched.
- **Pause / Resume**: suspends the review leaving the repo clean so you can switch
  branches, and resumes with the fixes back in place.
- **Automatic recovery** when you leave the scratch branch without pausing, detected
  through a watcher on `.git/HEAD`.
- **Auto-stash** of work in progress at start, handed back when the review ends.
- **Workbench tinting** during a review (yellow) and when it is adrift (red).
- Backup patches in `.git/branch-review/` and a dangling stash commit before every restore.
