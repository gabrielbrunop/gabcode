# Contributing

Bug reports are the most useful contribution. Open an
[issue](https://github.com/gabrielbrunop/gabcode/issues) with what you did, what you expected, and
what happened, plus your GabCode version and operating system.

## Where a change belongs

GabCode is a fork of [T3 Code](https://github.com/pingdotgg/t3code) and merges its `main` from time
to time. A bug that T3 Code has too is best fixed there: the fix then reaches GabCode with the next
merge. Changes to GabCode's own parts (memory, the main session and workers, imports, GabCode
Connect) belong here.

## Pull requests

- **One problem per PR.** Include every change the fix needs across contracts, server, clients,
  tests and docs. Cleanup, refactors and a second fix go in their own PRs.
- **Show that it works.** Say how you found the problem, how you checked the fix, and what you saw.
  "Tests pass" is not evidence. UI changes need before and after screenshots, uploaded to the PR,
  not committed.
- **Keep it mergeable.** Rebase onto `main` when it moves, and keep CI green.

## Setup

See the [development runbook](docs/operations/00_development.md#first-checkout).
