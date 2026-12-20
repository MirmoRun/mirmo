# Security

## Reporting

Please do not open a public issue for security problems. Use GitHub's private vulnerability reporting on this repository (Security tab, "Report a vulnerability").

## Model

- Credentials (Linear API key, Jira token) are stored in `~/.mirmo/config.json` with mode 600. Nothing is sent anywhere except the tracker they belong to.
- The board binds to 127.0.0.1, rejects requests whose `Host` header is not local, and requires a per-install token for every write.
- Agents run inside a dedicated git worktree per task, never on your main branch.
- Shell commands proposed by an agent are classified by `src/gate.js`. Destructive ones pause until a human approves or denies them. For Claude Code this is enforced through a PreToolUse hook; for Codex and Gemini through their sandbox and approval modes.
- Remote approvals are off by default. `mirmo remote on` creates a random device token stored in `~/.mirmo/config.json`; it only leaves your machine inside the link you open yourself (in the URL fragment, which browsers do not send to servers). The relay stores waiting gates under a hash of that token for at most two days. A decision is accepted only with a fresh wallet signature naming that device and a wallet holding the required $MIRMO. Anyone with the link can see waiting gates, so keep it private, and `mirmo remote off` to stop.
- Gates are a safety net, not a sandbox. Run agents on repositories and machines you are comfortable letting them write to.
