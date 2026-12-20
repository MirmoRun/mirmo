# Security

## Reporting

Please do not open a public issue for security problems. Use GitHub's private vulnerability reporting on this repository (Security tab, "Report a vulnerability").

## Model

- Credentials (Linear API key, Jira token) are stored in `~/.mirmo/config.json` with mode 600. Nothing is sent anywhere except the tracker they belong to.
- The board binds to 127.0.0.1, rejects requests whose `Host` header is not local, and requires a per-install token for every write.
- Agents run inside a dedicated git worktree per task, never on your main branch.
- Shell commands proposed by an agent are classified by `src/gate.js`. Destructive ones pause until a human approves or denies them. For Claude Code this is enforced through a PreToolUse hook; for Codex and Gemini through their sandbox and approval modes.
- Gates are a safety net, not a sandbox. Run agents on repositories and machines you are comfortable letting them write to.
