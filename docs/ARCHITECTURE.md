# Architecture

```
ticket / goal
     │
     ▼
 src/engine.js ── prepare → plan → code → test → commit → push → pr → review → report
     │                │        │                                  │
     │         src/providers.js (claude · codex · gemini · ollama)│
     │                │                                           │
     │          src/gate.js + src/hook.js  ◄── approve / deny ── board, CLI
     │
 src/db.js  (~/.mirmo/runtime/state.db, SQLite WAL)
```

## Modules

| File | Role |
|---|---|
| `bin/mirmo.js` | Entry point. |
| `src/cli.js` | Argument parsing and every command. |
| `src/engine.js` | Creates tasks and runs the stage loop. Writes a checkpoint after each stage so a task can resume. |
| `src/providers.js` | Starts each agent CLI with the right flags, streams its output into task events, keeps session ids for resume. Ollama gets its own tool loop (`list_dir`, `read_file`, `write_file`, `run_command`, `finish`). |
| `src/gate.js` | Classifies shell commands with built-in and user regexes, opens gates and waits for a decision. |
| `src/hook.js` | Claude Code PreToolUse hook. Lets safe commands through, opens a gate for the rest. |
| `src/git.js` | Worktree per task, commit, push, draft PR, PR comments and diffs through `gh`. |
| `src/trackers/` | Linear, Jira and GitHub: list tickets, read one, comment, move state. `index.js` parses ticket references and URLs. |
| `src/remote.js` | Opt-in relay sync: publishes waiting gates to mirmo.run and applies decisions signed by $MIRMO holders. |
| `src/scheduler.js` | Cron parsing, jobs that create tasks, objectives, and the background runner (parallel limit, orphan recovery). |
| `src/server.js` | Local HTTP board and JSON API, server-sent events for live logs. |
| `src/db.js` | Tables: projects, tasks, events, checkpoints, gates, jobs, objectives, receipts. |
| `src/config.js` | `~/.mirmo/config.json` (mode 600). |
| `board/index.html` | The board UI, one file, no build. |
| `site/` | mirmo.run: static page plus a Cloudflare Worker (`/api/stats`, `/api/feedback`, `/api/holder`, `/api/relay`, `/api/ca`). Wallet signatures are checked with EIP-191 recovery (`site/src/sig.js`) and balances are read from Robinhood Chain over JSON-RPC. Not part of the CLI package. |

## Where things live

```
~/.mirmo/
  config.json          credentials and defaults (600)
  runtime/state.db     tasks, events, checkpoints, gates
  worktrees/<project>/<task>/   one git worktree per task
```

## Resume

Every stage ends with a checkpoint row. On start the runner marks tasks whose process died as orphans and puts them back in the queue; `runTask` reads the last checkpoint and continues from the next stage. Claude Code and Codex resume their own session with the stored session id.

## Team mode (v2)

A team task (`kind = 'team'`) runs `prepare → split → spawn → crew → merge → test → commit → push → pr → review → report`.

- **split**: the lead agent runs read-only and returns a JSON list of parts. The list goes through the plan gate; a denial with a note clears the parts and the lead splits again with the note.
- **spawn**: one child task per part (`kind = 'sub'`, `parent_id` = the team). Children run `prepare → code → test → commit`, each in its own worktree and branch, with their own checkpoints.
- **crew**: the team claims queued children atomically (`Tasks.claim`) and runs them in a pool sized by `maxParallel`. The daemon's own queue skips children, so only their team runs them. On resume, failed or stopped parts and parts left running by a dead process go back to the queue.
- **merge**: every child branch is merged into the team branch with `--no-ff`. On conflict the lead agent edits the files, the engine checks that no conflict marker is left, then commits. Leftover markers abort the merge and fail the stage.

From **test** on, a team behaves like a normal task, so one PR and one review cover the whole change.
