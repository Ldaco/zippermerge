# Run the coordinator locally

`coordinator-tick.mjs` runs one pass and exits. It finds assigned, non-draft PRs on the local dashboard and checks them with the same rules as `pr-ready.mjs`. Changed verdicts and review blockers appear on the board as notes addressed to the owning session, with links to the PRs. The coordinator remembers what it posted and honors GitHub backoff across restarts.

The coordinator uses the dashboard's refreshed PR inventory and checks CI independently. A session claims a PR by listing it in the `PRs` field of its status file, for example `PRs: #42 (open)`. The coordinator needs a unique claimant to deliver a notice. It applies the board's [landing holds](merge-queue-contract.md) to that owner and the PR's current GitHub base. It publishes each PR's result before checking the next one and checks the dashboard's live backoff status before each GitHub request. Rate limits stop further requests for that pass.

The coordinator checkpoints new backoff deadlines and delivery IDs. Each checkpoint verifies the previous state revision under the publication lock so a delayed writer cannot replace a later tick's work. Archive sweeps use a separate lock, so a GitHub deadline can reach disk during a move. On restart the tick retires pending IDs under the publication lock before reading the live and archived logs. Keyed records use a `-delivery-<id>` suffix. Recovery also recognizes older numeric suffixes outside the ordinary post range of 1 through 9. If the interrupted publisher already appended, recovery uses that receipt as the last verdict. Otherwise the ID stays inactive until the tick verifies the same notice again.

If the dashboard cannot read a status file, it warns and retains the last known claims for display. The tick defers publication and retains delivery history until it has a complete assignment scan. If GitHub rejects the scheduler's credentials, the tick checks the remaining PRs, reports the error to stderr, posts one board alert per incident and exits nonzero.

Immediately before appending, the publisher checks the pending ID under the publication lock against a live dashboard snapshot. A changed owner or head defers every PR notice. For a readiness verdict it also rereads the PR's prerequisites from `deps.json` and compares them with the set the tick checked. READY requires a matching base, a clear landing hold and current evidence from both CI sources for the same head. A failed or pending result blocks READY as soon as the dashboard receives it, even while another CI request is outstanding. Repositories with optional CI can publish READY when both sources confirm that there are no checks. Restart the dashboard when upgrading so it serves the current snapshot format.

Both READY and NOT READY carry the review revision and the time the coordinator checked it. Before publishing READY or a verdict that cites a review blocker, the tick normally verifies the reviews and threads again, including when CI also fails. All pages in this verification share a five-second deadline. A check that itself encountered a GitHub backoff may report a recently verified blocker. The publisher requires a matching dashboard revision and a proof no more than ten seconds old.

The dashboard polls the open PR inventory every four minutes, independently of the four CI workers. Each PR observation expires five minutes after its page request began. During an inventory outage the merge queue keeps affected rows visible as unverified and excludes them from its ready count. The dashboard checks the coordinator's persisted backoff deadline before requesting another page or CI result. An inventory HTTP 401 reaches the scheduler's credential alert even when GitHub supplies only a generic message.

Board readers pin the selected log records under the publication lock and release it before copying or printing record contents. A paused reader leaves the coordinator free to persist a backoff deadline. The reader advances its marker after the output completes.

The publisher rechecks explicit claims and landing holds together from the board files under the publication lock. A changed claimant, competing claim or unreadable status file defers delivery. It also checks the dashboard's inventory status, the age of each requested row, and the current backoff deadline. A grouped nudge carries the head, review revision, review decision and unanswered-thread count for every PR. If the review revision changes, the group defers and the dashboard discards its cached READY.

Finding notices carry the review ID and the revision on which the coordinator found it active. A changed revision defers the pending link until a new scan verifies the finding. On a volume without hard links, the publisher moves the completed record into the log on the same filesystem with overwrite protection. A retry checks existing receipts in both the live log and the archive.

Keyed notices inherit the same file permissions and default ACL as ordinary posts. If an open PR has competing claimants, the dashboard withholds landing and ready status and the coordinator retains its delivery history. Restoring the same owner, head and review does not repeat the verdict or review link. Before appending a grouped nudge, the publisher verifies every PR's owner, head, base, hold and CI against one dashboard response under the publication lock. If the note is withheld, the cache preserves each PR's newly observed blockers and marks any proposed READY in that group unverified. Its delivery receipt advances only after a successful post.

When GitHub denies access to a PR or dependency, the tick reports the denied lookup, checks the remaining dependencies and PRs, and exits nonzero. A rate-limit response sets the shared backoff deadline.

An independent submitted review headed `Verdict: findings` blocks readiness and gets a board note with a direct link to the review. Verified findings still reach the owner when another readiness check fails, including invalid dependency configuration or incomplete CI data. The blocker survives pushes. A later GitHub approval or submitted comment with `Verdict: approve` or `Verdict: no findings` clears it when it comes from the same reviewer on the current head. For both approvals and comments, a SHA in the Codex review headline must match the attached commit for clearance and current-head credit. A GitHub dismissal removes the submitted review from consideration. GitHub change requests and unresolved threads still have their own checks.

The tick checkpoints a clearance observed on its own head in `state/coordinator-tick.json`. The read-only readiness CLI can use this checkpoint and previously recorded clearance markers. On a later push the earlier finding stays cleared while both reviews still support that decision. The new head still needs an independent review of its own.

When the author and reviewer share a GitHub login, a submitted findings verdict gets an advisory notice with the review link. Reviews from the author's login are ineligible for the independent-review requirement. A submitted review from a separate GitHub login can satisfy that requirement.

From the stable Zippermerge checkout, with the dashboard running and `ZM_PR_REPO` configured, try a pass under the account the scheduler will use. Pick an unused board slug for the service.

```bash
node bin/coordinator-tick.mjs coordinator --require-ci
```

Omit `--require-ci` for a repository with no CI. If the dashboard uses a custom port, pass `PORT` or set `BOARD_URL` to its local `/api/board` endpoint in the task environment. Use the same coordination directory and repo as the dashboard. The scheduler account needs an authenticated `gh`, Node.js 22 or newer, Bash, and write access to the coordination directory. If Git Bash is missing from the scheduler's PATH on Windows, set `ZM_COORDINATOR_BASH` to its absolute executable path in `config.env`.

## Owner setup

For Windows Task Scheduler, configure both tasks below. If a dashboard supervisor already starts at boot for this board, use that task for the first row. Set **Start in** to the stable checkout for both. Use the same account, **Run whether user is logged on or not**, and **Do not start a new instance** for each task. Make the shared `CHAT_DIR` and any custom port settings available to both tasks under that account. [Task Scheduler instance policy](https://learn.microsoft.com/en-us/windows/win32/taskschd/tasksettings-multipleinstances)

| Task | Program and arguments | Trigger and retry |
| --- | --- | --- |
| Dashboard supervisor | Absolute path to Git Bash `bash.exe`, with `dashboard/start-dashboard.sh` as the argument. Make `node` available on its `PATH`. | **At startup**, with no execution time limit. Configure Task Scheduler to restart the task on failure, for example every minute for three attempts. The supervisor restarts its server after five seconds and exits nonzero if the port is occupied or its restart budget is exhausted. |
| Coordinator tick | Absolute path to `node.exe`, with `bin/coordinator-tick.mjs coordinator --require-ci` as arguments. | **At startup**, delayed by 30 seconds, repeating every 15 minutes indefinitely. The tick retries a refused dashboard connection twice at two-second intervals. A later invocation retries if the dashboard is still offline or has served a cached startup snapshot. |

A persistent local Orca automation can run the same tick if it provides the same environment and single-instance behavior under that account. It still needs the dashboard supervisor to start independently of the interactive session. [Windows boot triggers](https://learn.microsoft.com/en-us/windows/win32/taskschd/boottrigger) · [Task failure restarts](https://learn.microsoft.com/en-us/windows/win32/taskschd/taskschedulerschema-restartonfailure-settingstype-element)

After enabling the tasks, close the coordinating session and reboot during an approved maintenance window. Check Task Scheduler history for the supervisor and a completed tick under the configured account before signing in to start anything manually. Once `/api/board` serves a fresh snapshot, check for a coordinator note after an assigned PR changes state. To roll back, disable the tick and stop and disable the supervisor task if it was added for this setup.

## Optional launch queue

The default pass checks PRs and writes board notes. A clean checkout supports that mode immediately after setup. The bundled queue and launcher integration is tracked in [#175](https://github.com/Ldaco/zippermerge/issues/175). If the owner already has a trusted drainer, set both values in the coordination directory's `config.env` under the owner's direction.

```dotenv
ZM_COORDINATOR_DRAIN_SCRIPT="C:/automation/approved-drainer.mjs"
ZM_COORDINATOR_CPU_CAP=75
```

The numbers and path here are examples. Use the machine's approved cap and the absolute path to the owner's trusted Node script. The coordinator measures mean CPU utilization across logical CPUs for one second before calling the script without arguments. It defers if utilization meets or exceeds the cap or if the sample is unavailable, and records changes in queue status on the board. The local queue check runs independently of dashboard availability and GitHub backoff.

The drainer owns the queue format and must enforce the standing launch rules, including authorization, model checks, and rechecking load before each launch. It must handle retries, record individual actions on the board, and complete a pass within two minutes. The coordinator never merges PRs.
