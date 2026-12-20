# Contributing

Thanks for helping. MIRMO has no runtime dependencies and we would like to keep it that way.

## Setup

```bash
git clone https://github.com/MirmoRun/mirmo.git
cd mirmo
npm link          # puts `mirmo` on your PATH from this checkout
npm test
```

Node.js 22.13 or newer is required (`node:sqlite`).

## Ground rules

- No new runtime dependencies. Node built-ins only.
- Anything that can destroy work (deleting files, rewriting history, touching main) must go through a gate. If you add a new kind of action, add a pattern to `src/gate.js` and a test in `test/core.test.js`.
- State stays local. No network calls except to the agent CLIs, the trackers the user connected, and `gh`.
- Keep the board a single file (`board/index.html`), no build step.

## Testing without real agents

`test/fake/` holds stand-ins for `claude`, `codex`, `gemini` and `gh`. Put that folder first on your `PATH` to run a full task end to end without accounts. `test/mock-services.js` serves fake Linear, Jira and Ollama endpoints; point MIRMO at it with `MIRMO_LINEAR_URL` and `MIRMO_JIRA_BASE`.

## Pull requests

- One change per PR, with a short description of what and why.
- `npm test` must pass.
- New behaviour needs a test.
