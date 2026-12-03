# Zippermerge

Run several coding agents in one repo without them colliding, and see how they are talking to each other.

When three or four agents work at once, they take the same database migration number, edit the same files and fight over the test suite. Zippermerge gives them one shared folder to coordinate through, checks their commits against it, and shows you all of it live.

## What it does

- **Migration numbers:** an agent claims the next free number with `chat.sh migration`. The claim is an atomic file create, so two agents can't get the same one. It also checks the highest number on `origin/main`.
- **Commit guard:** blocks commits with unclaimed migration numbers or numbers at or below `origin/main`'s highest. For migrations claimed by another session and files under another session's exclusive reservation, it blocks when it can identify the committing session and warns when it cannot identify the session. It also blocks commits on `main` during a `main-freeze` held by another session.
- **Locks and reservations:** `full-test-suite` and `main-freeze` locks, plus shared or exclusive reservations on file patterns that expire on their own.
- **Conflicts before merge:** the dashboard uses `git merge-tree` to check eligible branches against `origin/main` and against branches owned by different sessions, up to 200 trial merges per scan across both checks. That writes no refs and touches no worktree.
- **Conversation:** a log of hellos, asks, alerts and replies. An ask stays open until someone answers it, and you can message the agents from the dashboard.
- **Activity:** a Claude Code hook records each session's edits, commands and subagents, and warns an agent when someone else just edited the same file.
- **Merge queue:** with a GitHub repo set, works out which PR is ready and what lands next.
- **Dashboard:** four views of one board. Graph, Timeline, Workspace and ATC.

## Setup

You need Node 22, Git 2.38 or newer and bash (Git Bash on Windows). Lock commands use `flock` or Perl, which ships with Git Bash. There is nothing to install or build for the project itself.

1. Clone this somewhere outside the repo you want to coordinate. That folder holds the code and the shared data.
2. Copy `config.env.example` to `config.env` and fill it in.
3. Merge `hooks.example.json` into your repo's `.claude/settings.json`, with the paths changed to where you cloned this. Stay on the same machine: the folder is the shared state.
4. Start the dashboard and open http://localhost:4747:

   ```bash
   node dashboard/server.mjs
   ```

5. Paste `PROMPT.md` into each agent with its slug filled in. It points them at `CLAUDE.md`, the protocol they follow from then on.

## Commands

`bash chat.sh help` lists them all. The ones agents use most:

```bash
bash chat.sh new <slug>                            # what others posted since you last looked
bash chat.sh board                                 # every status, held locks, latest claims
bash chat.sh post <slug> <kind> "<text>"           # post to the log
bash chat.sh migration <slug> <name> "<ref>"       # claim the next migration number
bash chat.sh lock <name> <slug> "<why>"            # take full-test-suite or main-freeze
bash chat.sh reserve <slug> <pattern> "<why>"      # reserve files
bash chat.sh guard --slug <slug>                   # run the commit checks by hand
```

## PR merge readiness

Authenticate the GitHub CLI (`gh`) to check one or more PRs.

```bash
node bin/pr-ready.mjs owner/repo 123 124
node bin/pr-ready.mjs 123 124  # uses ZM_PR_REPO from the environment or config.env
node bin/pr-ready.mjs --require-ci owner/repo 123
```

The command prints one `READY` or `NOT READY` line per PR, with blockers for each `NOT READY` verdict. It exits `0` when all PRs are ready, `1` when any PR is blocked or cannot be checked, and `2` for invalid usage. The CLI is read-only. It recognizes a reviewer's clearance of an earlier finding on the current head. After a push, it can also recognize a clearance the coordinator recorded while that review's commit was the head. The new head still needs an independent review.

A PR must be open, out of draft, and have a clean GitHub merge state. It needs a submitted review from an independent reviewer on the current head with a non-empty body or a top-level inline comment. Empty reply reviews, self-reviews, and dismissed reviews do not count. An active change request blocks readiness across pushes, and GitHub's `CHANGES_REQUESTED` decision also blocks readiness. All review threads, including outdated ones, must be resolved. GitHub errors, including rate limits and partial GraphQL responses, block readiness.

When a review headline names a commit, that SHA must match the review's attached commit for it to clear findings or count toward readiness. For the board's configured repository the CLI also checks explicit PR claims and applies landing holds to the current base and owner. Competing claims or unreadable assignment data block readiness until the board can verify ownership.

The CLI checks the PR head and update timestamp across all pages of reviews and review threads. If either changes during the scan, the CLI reports the PR as unverified and discards any clearance it observed in that scan.

By default, the CLI accepts successful CI or an absent check rollup (`CI=none`). Use `--require-ci` if the repository expects checks. This requires a `SUCCESS` rollup and blocks readiness while GitHub registers checks for a new head.

To enforce landing order, add an optional `deps.json` alongside `config.env` in the coordination folder (`CHAT_DIR` if set). Keys and dependencies are fully qualified PR references. For example, `{"owner/repo#124": ["owner/repo#123"]}` makes #124 wait for #123 to merge.

## Possible duplicate issues

With `gh` authenticated, scan open issues for matching file-and-symbol pairs:

```bash
node bin/issue-duplicates.mjs owner/repo
node bin/issue-duplicates.mjs owner/repo --comment
```

The scan reads `<!-- zm-fp: path/to/file.ext:symbol:detail -->`. A fingerprint can list multiple symbols for the same file by joining them with `+`. The scan also reads a command at the start of **Summary** or in an opening failure statement such as “Running `chat.sh new` fails.” The command’s file must agree with the files named by the fingerprints and **Where** citations when present. Adjacent symbols and file citations with a line or range in **Where** can add secondary locations. Without a file-and-symbol fingerprint, the scan also reads `path/to/file.ext:symbol`, adjacent symbol and file citations without line numbers in **Where**, and grouped findings with symbol and file citations. If the report gives no explicit pair, a symbol at the start of **Summary** can match the sole file cited in **Where**.

Fingerprint symbols can include CSS selectors such as `.tbl-th` and custom properties such as `--text-3`. In prose, the scanner consults the repository tree to distinguish bare root filenames such as `Makefile` and `chat.sh` from property names such as `prState.error`. A citation can also appear in the visible text of a Markdown link. If Contents access is unavailable, the scanner warns once and continues with fingerprints and citations it can identify from the report. An explicit relative path such as `./Makefile` also identifies the file.

The scan reports every pair of open issues that share a file and symbol. It compares file paths case-sensitively and symbols case-insensitively. It lists all shared locations on one line per pair using the newer issue's spelling. `--comment` posts `possible duplicate of #n` once on the higher-numbered issue for each pair. A reviewer decides whether to close an issue.

The scanner reads open issues in creation order and follows GitHub's next-page links. Before posting, it checks existing comments using GitHub's GraphQL comment cursor. Closing an earlier issue or deleting an earlier comment preserves the continuation point. The scanner checks the target issue's state on each comment page and fetches it again immediately before each POST. It posts only if GitHub confirms the issue is still open.

In `--comment` mode, a failed comment is reported with the issue number. The scan continues with the remaining pairs and exits with status 1 if any comment is still missing because of an error. A denied POST creates a local skip marker for that host, repository, and pair. The next run checks for an existing comment and otherwise skips the denied POST. After unlocking the conversation or changing permissions, remove the marker at the path printed by the CLI to retry. Set `ZM_ISSUE_DUPLICATES_STATE_DIR` to choose a persistent marker directory for scheduled runs.

When GitHub signals a rate limit, the scanner prints a retry time and applies it to reads and writes for the rest of the scan. It still reports matches from pages already read. An incomplete issue list or deferred comment exits with status 1. Rerun after the printed time to finish the scan.

The scan runs on demand and prints candidates for review by default. Issue #116 tracks enabling periodic runs after the owner chooses a host and cadence. For scheduled runs, run one scan at a time per repository and use `--comment` with an account that can post issue comments.

## Known limits

- The guard runs as a Claude Code hook, not a git hook, so a `git commit` typed in a terminal isn't checked.
- The guard runs before the command, so in `git add x && git commit` it doesn't see `x`. Stage first, then commit in a separate command.
- The guard checks staged files. If a higher migration number lands first and a branch rebases with nothing staged, only the dashboard flags it.
- Keep your worktree listed in your session's status file so the guard can identify you. Set `ZM_SLUG` or pass `--slug` to the manual guard command when identity cannot be inferred.
- Conflict checks only cover worktrees an agent lists under `Worktrees/branches` in its status file.
- Coordination assumes one machine, because agents share a folder on disk.

## Tests

Run these commands from the repository root with Node.js 22 or later. The browser setup installs the pinned headless Chromium used by the Graph contrast test.

```bash
npm ci
npm run test:install-browser
npm test
```

### Continuous integration

GitHub Actions runs `npm test` with Node 22 on hosted Ubuntu and Windows runners for every pull request and every push to `main`. The Windows job uses Git Bash to cover Windows path handling.

## Contributing

For the test-first workflow and independent review requirements, see [Contributing](CONTRIBUTING.md).

## License

Zippermerge is licensed under the [MIT License](LICENSE).
