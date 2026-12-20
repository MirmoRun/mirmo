import { Gates } from './db.js';
import { syncRemote } from './remote.js';
import { loadConfig } from './config.js';
import { sleep } from './util.js';

// Commands that never run without a human saying yes.
const BUILTIN = [
  [/\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-r\b|--recursive)/i, 'recursive delete'],
  [/\bRemove-Item\b.*-Recurse/i, 'recursive delete'],
  [/\b(rmdir|rd)\s+\/s/i, 'recursive delete'],
  [/\bgit\s+push\b.*(\s-f\b|--force|--force-with-lease|\s\+\S)/i, 'force push'],
  [/\bgit\s+push\b.*\b(main|master|trunk|production|prod)\b/i, 'push to protected branch'],
  [/\bgit\s+reset\s+--hard\b/i, 'hard reset'],
  [/\bgit\s+clean\s+-[a-z]*f/i, 'git clean'],
  [/\bgit\s+branch\s+-D\b/i, 'branch delete'],
  [/\bgit\s+(checkout|switch)\s+(main|master)\b/i, 'touching main'],
  [/\bgit\s+merge\b/i, 'merge'],
  [/\bgh\s+pr\s+merge\b/i, 'merge'],
  [/\bgh\s+repo\s+delete\b/i, 'repo delete'],
  [/\bdrop\s+(table|database|schema|index|view)\b/i, 'schema drop'],
  [/\btruncate\s+(table\s+)?\w/i, 'truncate'],
  [/\balter\s+table\b.*\bdrop\b/i, 'schema drop'],
  [/\bdelete\s+from\s+\w+\s*(;|$)/i, 'delete without where'],
  [/\b(prisma\s+migrate\s+reset|db:drop|db:reset|migrate:fresh)\b/i, 'database reset'],
  [/\b(terraform|tofu)\s+destroy\b/i, 'infra destroy'],
  [/\bkubectl\s+delete\b/i, 'cluster delete'],
  [/\b(npm|pnpm|yarn)\s+publish\b/i, 'publish package'],
  [/\b(curl|wget|iwr|Invoke-WebRequest)\b.*\|\s*(sh|bash|zsh|iex|pwsh|powershell)\b/i, 'pipe to shell'],
  [/\bsudo\b/i, 'sudo'],
  [/\bchmod\s+-R\s+777\b/i, 'chmod 777'],
  [/\b(mkfs|format\s+[a-z]:|diskpart)\b/i, 'disk format'],
  [/\bdd\s+if=/i, 'raw disk write'],
  [/:\(\)\s*\{\s*:\|:&\s*\};:/, 'fork bomb'],
  [/\bshutdown\b|\breboot\b/i, 'power']
];

export function classify(command) {
  const cmd = String(command || '');
  for (const [re, why] of BUILTIN) if (re.test(cmd)) return why;
  for (const src of loadConfig().gatePatterns || []) {
    try { if (new RegExp(src, 'i').test(cmd)) return 'custom rule'; } catch {}
  }
  return null;
}

// Open a gate and block until a human decides. Returns { approved, note }.
export async function waitForDecision(task_id, kind, detail, { timeoutMs = 24 * 3600_000 } = {}) {
  const g = Gates.open(task_id, kind, detail);
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const cur = Gates.get(g.id);
    if (cur && cur.status !== 'pending') return { approved: cur.status === 'approved', note: cur.note, gate: cur };
    syncRemote().catch(() => {});
    await sleep(700);
  }
  Gates.decide(g.id, false, 'timed out');
  return { approved: false, note: 'timed out', gate: Gates.get(g.id) };
}
