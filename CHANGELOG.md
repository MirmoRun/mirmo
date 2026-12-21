# Changelog

## 2.0.0

- Team mode: `mirmo team "<goal>" --agents 3` (or `mirmo run "<goal>" --team 3`). A lead agent splits the change into 2 to 6 parts, one agent per part works in parallel in its own worktree, the lead merges the branches and resolves conflicts, then the usual test, commit, push, draft PR, review and report run once for the whole change.
- The plan gate now covers the team split: approve the parts before any agent writes code, or deny with a note and the lead splits again.
- Parts run in a pool sized by `maxParallel`. Each part checkpoints like a normal task; resuming a team after a crash picks up unfinished parts where they stopped.
- The PR body lists every part and its branch.
- Board: "Team of N" option on new tasks, TEAM tag and indented parts in the list, live part status in the team panel.
- CLI: `tasks` and `show` list the parts of a team; foreground runs stream every part with a `[i/n]` prefix.

## 1.1.1

- Published on npm: `npm install -g @mirmo/cli` (the command stays `mirmo`).
- Board: branch, checkpoints and spend update live in the task panel; gate lines in the log show the title only, the full detail stays in the approval card.
- CLI: `show`, `resume`, `stop`, `approve` and `deny` print usage when the id is missing.

## 1.1.0

- `mirmo remote on | off`: approve or deny gates from your phone through mirmo.run, for wallets holding $MIRMO. When the terminal cannot prompt, foreground runs wait for the phone instead of denying.
- mirmo.run: roadmap votes signed with a wallet and weighted by $MIRMO held on Robinhood Chain; `/remote` page; `/api/holder/<address>`.

## 1.0.0

First public release.

- CLI `mirmo` with `init`, `doctor`, `run`, `tasks`, `show`, `resume`, `stop`, `gates`, `approve`, `deny`, `tickets`, `review`, `job`, `goal`, `connect`, `config`, `project`, `gate`, `clean`, `stats`.
- Task loop: prepare, plan, code, test (with fix retries), commit, push, draft PR, second-agent review, report back to the ticket. Checkpoint after every stage, resume after a restart.
- Providers: Claude Code, Codex CLI, Gemini CLI, Ollama (built-in tool loop).
- Trackers: Linear (GraphQL), Jira Cloud (REST v3), GitHub issues (via `gh`).
- Command gates for destructive actions, optional plan and push gates, deny with a note.
- Scheduled jobs (cron syntax and `@hourly`, `@nightly`…) and objectives with observe, decide, act receipts.
- Local board on 127.0.0.1 with live logs, approvals, tickets, jobs, objectives and chat.
