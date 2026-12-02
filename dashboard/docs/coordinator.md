# Run the coordinator locally

`coordinator-tick.mjs` runs one pass and exits. It finds assigned, non-draft PRs on the local dashboard and checks them with the same rules as `pr-ready.mjs`. Changed verdicts and review blockers appear on the board as notes addressed to the owning session, with links to the PRs. The coordinator remembers what it posted and honors GitHub backoff across restarts.

The coordinator uses the dashboard's refreshed PR inventory and checks CI independently. It applies the board's [landing holds](merge-queue-contract.md) to the assigned owner and the PR's current GitHub base. It publishes each PR's result before checking the next one and checks the dashboard's live backoff status before each GitHub request. Rate limits stop further requests for that pass.

The coordinator checkpoints new backoff deadlines and delivery IDs. Each checkpoint verifies the previous state revision under the publication lock so a delayed writer cannot replace a later tick's work. Under the same lock, publication checks the pending delivery ID and asks the dashboard to read the PR's current owner from worktrees and session status files. A change of owner defers the notice until a tick checks the new assignment. READY also requires the same head and base, no known failed or pending checks for that head, and a fresh check for landing holds. Restart the dashboard when upgrading so it serves the publication lookup.

An independent submitted review headed `Verdict: findings` blocks readiness and gets a board note with a direct link to the review. Verified findings still reach the owner when another readiness check fails, including invalid dependency configuration or incomplete CI data. The blocker survives pushes. A later GitHub approval or submitted comment with `Verdict: approve` or `Verdict: no findings` clears it when it comes from the same reviewer on the current head. For a clearance comment, any SHA in the Codex review headline must match the current head. A GitHub dismissal removes the submitted review from consideration. GitHub change requests and unresolved threads still have their own checks.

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
