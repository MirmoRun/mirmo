# MIRMO

[![ci](https://github.com/MirmoRun/mirmo/actions/workflows/ci.yml/badge.svg)](https://github.com/MirmoRun/mirmo/actions/workflows/ci.yml) ![node](https://img.shields.io/badge/node-%3E%3D22.13-339933) ![deps](https://img.shields.io/badge/dependencies-0-blue) [![license](https://img.shields.io/badge/license-MIT-lightgrey)](LICENSE)

[mirmo.run](https://mirmo.run) · [@usemirmo](https://x.com/usemirmo)

Coding agents from ticket to reviewed pull request, on your own machine.

Point an agent at a Linear, Jira or GitHub ticket. MIRMO plans, codes in an isolated git worktree, runs your tests and fixes failures, commits, opens a draft PR, has a second agent review the diff, and reports back on the ticket. Anything destructive waits for you.

```bash
npm install -g @mirmo/cli      # or run once: npx @mirmo/cli help
cd your-repo
mirmo init
mirmo run --ticket ENG-42      # or: mirmo run "add rate limiting to /login"
mirmo team "add billing" --agents 3   # v2: one change, several agents in parallel, one PR
mirmo board                    # local dashboard at http://127.0.0.1:41777
```

## Requirements
- Node.js 22.13+
- At least one agent: Claude Code, Codex CLI, Gemini CLI, or Ollama running locally
- `gh` logged in for pushes and PRs (`gh auth login`)

## The loop
`prepare → plan → code → test → commit → push → pr → review → report`

Every stage writes a checkpoint to `~/.mirmo/runtime/state.db` (SQLite, WAL). Stop the runner, close the laptop, come back: the task wakes at the last checkpoint and the agent session resumes (Claude Code and Codex keep their session id).

## Team mode (v2)
`prepare → split → spawn → crew → merge → test → commit → push → pr → review → report`

One big change, several agents. The lead agent reads the repo and splits the goal into 2 to 6 parts that touch different files. Each part gets its own agent, branch and worktree and runs `prepare → code → test → commit` in parallel (pool size: `mirmo config set maxParallel 3`). The lead then merges every part into the team branch, resolves conflicts, and the whole change goes through tests, a single draft PR and one review.

- `mirmo gate on plan` shows you the split before any code is written. Deny with a note ("make it two parts") and the lead splits again.
- A failed part does not sink the team: fix what you need and `mirmo resume <team id>`, finished parts are kept.
- `mirmo show <team id>` lists the parts, their status and branches.

## Gates
- Destructive shell commands (`rm -rf`, force push, push to main, `git reset --hard`, schema drops, `prisma migrate reset`, `terraform destroy`, `curl | sh`, `sudo`, publish…) pause the agent until you approve or deny. Add your own: `mirmo config rule "<regex>"`.
- Optional stage gates: `mirmo gate on plan` (approve the plan before code), `mirmo gate on push`.
- Deny with a note and the agent gets the note.
- Agents never touch your main branch: each task lives in `~/.mirmo/worktrees/<project>/<task>` on its own branch. Merging stays yours.

## Commands
| | |
|---|---|
| `mirmo run "<goal>"` / `--ticket KEY` | new task, runs in the terminal (or `--bg` for the board runner) |
| `mirmo team "<goal>" [--agents 3]` | v2: split the goal, agents build the parts in parallel, one PR |
| `mirmo tasks` / `show <id>` / `resume <id>` / `stop <id>` | follow and control tasks |
| `mirmo gates` / `approve <id>` / `deny <id> --note ".."` | what waits for you |
| `mirmo tickets` | open tickets from the project tracker |
| `mirmo review <pr> [--post]` | first-pass review of any PR |
| `mirmo remote on` / `off` | approve or deny gates from your phone ($MIRMO holders) |
| `mirmo claude -p ".."` (c, x, g, o) | one-shot question to any agent, read-only |
| `mirmo job add "@nightly" "<prompt>"` | scheduled work, each run is a normal gated task |
| `mirmo goal add "<title>" --every 6h` | objective with a worker: observe, decide, act, receipt |
| `mirmo connect linear\|jira\|github` | trackers (API key / API token / gh login) |
| `mirmo project set <key> <value>` | provider, model, review_provider, test_cmd, tracker, tracker_scope |
| `mirmo doctor` | check everything |

## $MIRMO
- **Roadmap votes.** On the feedback board at [mirmo.run](https://mirmo.run), holders sign with their wallet and vote. Each vote weighs the $MIRMO the wallet holds on Robinhood Chain at vote time, one vote per wallet per item.
- **Remote approvals.** `mirmo remote on` prints a private link. Open it on your phone, connect a wallet holding at least 0.01% of the supply, sign once, and every gate waiting on your machine (commands, plans, pushes) can be approved or denied with a note from there. Your terminal and board keep working as before. While remote is on, the text of waiting gates goes through the mirmo.run relay; turn it off with `mirmo remote off`.
- **Build fund.** Creator fees from $MIRMO trading fund the people building MIRMO. The CLI needs no token and no wallet.

## Local only
No account, no cloud, no telemetry. Remote approvals are the one opt-in exception (see above). State, credentials (`~/.mirmo/config.json`, mode 600) and checkpoints stay on your machine. The board listens on 127.0.0.1 only and refuses foreign hosts.

## Repository layout
- `bin/`, `src/` the CLI, runner, gates, providers and trackers
- `board/` the local board served on 127.0.0.1
- `test/` unit tests plus stand-ins for the agent CLIs and tracker APIs
- `site/` the mirmo.run website and its Cloudflare Worker

Run the tests: `npm test`

More: [architecture](docs/ARCHITECTURE.md) · [example config](examples/config.example.json) · [contributing](CONTRIBUTING.md) · [security](SECURITY.md) · [changelog](CHANGELOG.md)

MIT
