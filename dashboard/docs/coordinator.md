# Run the coordinator locally

`coordinator-tick.mjs` runs one pass and exits. It finds assigned, non-draft PRs on the local dashboard and checks them with the same rules as `pr-ready.mjs`. Changed verdicts and review blockers appear on the board as notes addressed to the owning session, with links to the PRs. The coordinator remembers what it posted and honors GitHub backoff across restarts.

From the stable Zippermerge checkout, with the dashboard running and `ZM_PR_REPO` configured, try a pass under the account the scheduler will use. Pick an unused board slug for the service.

```bash
node bin/coordinator-tick.mjs coordinator --require-ci
```

Omit `--require-ci` for a repository with no CI. If the dashboard uses a custom port, pass `PORT` or set `BOARD_URL` to its local `/api/board` endpoint in the task environment. Use the same coordination directory and repo as the dashboard. The scheduler account needs an authenticated `gh`, Node.js 22 or newer, Bash, and write access to the coordination directory. If Git Bash is missing from the scheduler's PATH on Windows, set `ZM_COORDINATOR_BASH` to its absolute executable path in `config.env`.

## Owner setup

Use one persistent schedule per board. In Windows Task Scheduler, set the action to the absolute path to `node.exe`, set the arguments to `bin/coordinator-tick.mjs coordinator --require-ci`, and set the starting directory to the stable checkout. Set a repeating trigger, for example every 15 minutes beginning at startup. Use **Run whether user is logged on or not** and **Do not start a new instance**. Keep the local dashboard available after startup as well. The first pass can fail if the dashboard is still starting. Later passes retry on the next trigger. The same command can be used by a persistent local Orca automation if it can run under that account and gives the job the same environment and single-instance behavior. [Task Scheduler instance policy](https://learn.microsoft.com/en-us/windows/win32/taskschd/tasksettings-multipleinstances)

After enabling the schedule, check the scheduler history and look for a coordinator note on the board after a PR changes state. Close the coordinating session and check that the next scheduled invocation still runs. To roll back, disable the schedule.

## Optional launch queue

The default pass only checks PRs and writes board notes. To enable queue draining, set both values in the coordination directory's `config.env` under the owner's direction.

```dotenv
ZM_COORDINATOR_DRAIN_SCRIPT="C:/automation/approved-drainer.mjs"
ZM_COORDINATOR_CPU_CAP=75
```

The numbers and path here are examples. Use the machine's approved cap and the absolute path to the owner's trusted Node script. The coordinator measures mean CPU utilization across logical CPUs for one second before calling the script without arguments. It defers if utilization meets or exceeds the cap or if the sample is unavailable, and records changes in queue status on the board.

The drainer owns the queue format and must enforce the standing launch rules, including authorization, model checks, and rechecking load before each launch. It must handle retries, record individual actions on the board, and complete a pass within two minutes. The coordinator never merges PRs.
