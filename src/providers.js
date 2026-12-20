import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { P, start, which, run } from './util.js';
import { classify, waitForDecision } from './gate.js';

// Forward slashes: Claude Code runs hooks through bash, also on Windows (Git Bash).
const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), 'hook.js').replace(/\\/g, '/');

export const PROVIDERS = {
  claude: { alias: 'c', bin: 'claude', label: 'Claude Code', resumable: true },
  codex: { alias: 'x', bin: 'codex', label: 'Codex CLI', resumable: true },
  gemini: { alias: 'g', bin: 'gemini', label: 'Gemini CLI', resumable: false },
  ollama: { alias: 'o', bin: null, label: 'Ollama (local)', resumable: false }
};

export function resolveProvider(name) {
  if (!name) return null;
  const n = String(name).toLowerCase();
  for (const [k, v] of Object.entries(PROVIDERS)) if (k === n || v.alias === n) return k;
  return null;
}

export async function providerStatus() {
  const out = {};
  for (const [k, v] of Object.entries(PROVIDERS)) {
    if (v.bin) out[k] = { ...v, installed: !!which(v.bin), path: which(v.bin) };
    else {
      let up = false;
      try { up = (await fetch(ollamaUrl('/api/tags'), { signal: AbortSignal.timeout(1500) })).ok; } catch {}
      out[k] = { ...v, installed: up, path: up ? ollamaUrl('') : null };
    }
  }
  return out;
}

const ollamaUrl = (p) => (process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/$/, '') + p;

// Live child processes per task so a stop request can kill them.
export const live = new Map();

/**
 * Run one agent turn.
 * mode: 'code' (may edit files), 'read' (plan / review, no edits)
 * Returns { ok, text, sessionId, costUsd }
 */
export async function runAgent(opts) {
  const p = resolveProvider(opts.provider) || 'claude';
  if (p === 'claude') return runClaude(opts);
  if (p === 'codex') return runCodex(opts);
  if (p === 'gemini') return runGemini(opts);
  return runOllama(opts);
}

function lines(stream, fn) {
  readline.createInterface({ input: stream }).on('line', (l) => { if (l.trim()) fn(l); });
}

function finish(child, taskId) {
  return new Promise((resolve) => {
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => { live.delete(taskId); resolve({ code: 127, err: String(e.message || e) }); });
    child.on('close', (code) => { live.delete(taskId); resolve({ code: code ?? 1, err }); });
  });
}

// ---------------- Claude Code
async function runClaude({ prompt, cwd, sessionId, mode = 'code', model, taskId, onEvent = () => {} }) {
  if (!which('claude')) return { ok: false, text: 'Claude Code is not installed (npm i -g @anthropic-ai/claude-code).' };
  const settings = path.join(P.tmp, `claude-settings-${taskId || 'adhoc'}.json`);
  fs.writeFileSync(settings, JSON.stringify({
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `node "${HOOK}"`, timeout: 86400 }] }] }
  }));
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--settings', settings];
  if (mode === 'code') {
    args.push('--permission-mode', 'acceptEdits', '--allowedTools', 'Bash', 'Read', 'Edit', 'Write', 'MultiEdit', 'Glob', 'Grep', 'LS', 'TodoWrite');
  } else {
    args.push('--permission-mode', 'default', '--allowedTools', 'Read', 'Glob', 'Grep', 'LS', 'Bash',
      '--disallowedTools', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit');
  }
  if (model) args.push('--model', model);
  if (sessionId) args.push('--resume', sessionId);

  const child = start('claude', args, { cwd, env: { ...process.env, MIRMO_TASK_ID: taskId || '', MIRMO_HOME: P.home } });
  if (taskId) live.set(taskId, child);
  child.stdin.end(prompt);
  let text = '', sid = sessionId || null, cost = 0, isError = false;
  lines(child.stdout, (l) => {
    let m; try { m = JSON.parse(l); } catch { return onEvent('log', l); }
    if (m.session_id) sid = m.session_id;
    if (m.type === 'assistant') {
      for (const c of m.message?.content || []) {
        if (c.type === 'text' && c.text.trim()) onEvent('agent', c.text.trim());
        if (c.type === 'tool_use') onEvent('tool', `${c.name} ${toolSummary(c.input)}`);
      }
    } else if (m.type === 'user') {
      for (const c of m.message?.content || []) {
        if (c.type === 'tool_result' && c.is_error) onEvent('tool', `↳ ${String(flat(c.content)).slice(0, 400)}`);
      }
    } else if (m.type === 'result') {
      text = m.result || text; cost = m.total_cost_usd || 0; isError = !!m.is_error;
    }
  });
  const r = await finish(child, taskId);
  if (r.code !== 0 && !text) return { ok: false, text: r.err.trim() || `claude exited ${r.code}`, sessionId: sid, costUsd: cost };
  return { ok: !isError && r.code === 0, text, sessionId: sid, costUsd: cost };
}

const flat = (c) => (Array.isArray(c) ? c.map((x) => x.text || '').join(' ') : c);
function toolSummary(i = {}) {
  if (i.command) return i.command;
  if (i.file_path) return i.file_path;
  if (i.pattern) return i.pattern;
  return JSON.stringify(i).slice(0, 160);
}

// ---------------- Codex CLI
async function runCodex({ prompt, cwd, sessionId, mode = 'code', model, taskId, onEvent = () => {} }) {
  if (!which('codex')) return { ok: false, text: 'Codex CLI is not installed (npm i -g @openai/codex).' };
  // Codex runs sandboxed: no network, writes only inside the task worktree.
  const args = ['exec', '--json', '--skip-git-repo-check', '--sandbox', mode === 'code' ? 'workspace-write' : 'read-only'];
  if (model) args.push('-m', model);
  if (sessionId) args.push('resume', sessionId);
  args.push('-');
  const child = start('codex', args, { cwd, env: process.env });
  if (taskId) live.set(taskId, child);
  child.stdin.end(prompt);
  let text = '', sid = sessionId || null, failed = false;
  lines(child.stdout, (l) => {
    let m; try { m = JSON.parse(l); } catch { return onEvent('log', l); }
    if (m.type === 'thread.started') sid = m.thread_id;
    const it = m.item;
    if (m.type === 'item.completed' && it) {
      if (it.type === 'agent_message') { text = it.text; onEvent('agent', it.text); }
      else if (it.type === 'command_execution') onEvent('tool', `Bash ${it.command} (exit ${it.exit_code})`);
      else if (it.type === 'file_change') onEvent('tool', `Edit ${(it.changes || []).map((c) => c.path).join(', ')}`);
      else if (it.type === 'error') { failed = true; onEvent('error', it.message); }
    }
    if (m.type === 'turn.failed' || m.type === 'error') { failed = true; onEvent('error', m.error?.message || m.message || l); }
  });
  const r = await finish(child, taskId);
  return { ok: r.code === 0 && !failed, text: text || r.err.trim(), sessionId: sid, costUsd: 0 };
}

// ---------------- Gemini CLI
async function runGemini({ prompt, cwd, mode = 'code', model, taskId, onEvent = () => {} }) {
  if (!which('gemini')) return { ok: false, text: 'Gemini CLI is not installed (npm i -g @google/gemini-cli).' };
  // Headless: the task comes on stdin, -p adds one line and keeps it non-interactive.
  // auto_edit lets edits through and refuses shell commands; plan is read-only.
  const args = ['-p', 'Follow the instructions above.', '--approval-mode', mode === 'code' ? 'auto_edit' : 'plan'];
  if (model) args.push('-m', model);
  const r = await run('gemini', args, {
    cwd, input: prompt,
    onOut: (d) => d.split(/\r?\n/).filter((x) => x.trim()).forEach((x) => onEvent('agent', x))
  });
  return { ok: r.code === 0, text: r.out.trim() || r.err.trim(), sessionId: null, costUsd: 0 };
}

// ---------------- Ollama: our own tool loop, every command goes through the gate.
const OLLAMA_TOOLS = [
  fn('list_dir', 'List files in a folder of the repo', { path: 'string' }),
  fn('read_file', 'Read a text file of the repo', { path: 'string' }),
  fn('write_file', 'Create or overwrite a text file in the repo', { path: 'string', content: 'string' }),
  fn('run_command', 'Run a shell command at the repo root', { command: 'string' }),
  fn('finish', 'Call when the work is done, with a short summary', { summary: 'string' })
];
function fn(name, description, props) {
  return {
    type: 'function',
    function: {
      name, description,
      parameters: { type: 'object', properties: Object.fromEntries(Object.entries(props).map(([k, t]) => [k, { type: t }])), required: Object.keys(props) }
    }
  };
}

async function runOllama({ prompt, cwd, mode = 'code', model, taskId, onEvent = () => {} }) {
  const m = model || process.env.OLLAMA_MODEL || 'qwen2.5-coder:14b';
  const tools = mode === 'code' ? OLLAMA_TOOLS : OLLAMA_TOOLS.filter((t) => !['write_file', 'run_command'].includes(t.function.name));
  const messages = [
    { role: 'system', content: 'You are a coding agent working inside a git repository. Use the tools. Keep changes minimal and correct. Call finish when done.' },
    { role: 'user', content: prompt }
  ];
  const inside = (p) => {
    const abs = path.resolve(cwd, p || '.');
    if (!abs.startsWith(path.resolve(cwd))) throw new Error('path outside the repository');
    return abs;
  };
  for (let step = 0; step < 60; step++) {
    let res;
    try {
      res = await fetch(ollamaUrl('/api/chat'), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: m, messages, tools, stream: false })
      });
    } catch (e) { return { ok: false, text: `Ollama not reachable at ${ollamaUrl('')}: ${e.message}` }; }
    if (!res.ok) return { ok: false, text: `Ollama error ${res.status}: ${await res.text()}` };
    const msg = (await res.json()).message || {};
    messages.push(msg);
    if (msg.content?.trim()) onEvent('agent', msg.content.trim());
    const calls = msg.tool_calls || [];
    if (!calls.length) return { ok: true, text: msg.content || '', sessionId: null, costUsd: 0 };
    for (const c of calls) {
      const name = c.function?.name; const a = c.function?.arguments || {};
      let out = '';
      try {
        if (name === 'finish') return { ok: true, text: a.summary || '', sessionId: null, costUsd: 0 };
        if (name === 'list_dir') out = fs.readdirSync(inside(a.path)).join('\n');
        else if (name === 'read_file') out = fs.readFileSync(inside(a.path), 'utf8').slice(0, 60000);
        else if (name === 'write_file') { const f = inside(a.path); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, a.content ?? ''); out = 'written'; }
        else if (name === 'run_command') {
          const why = classify(a.command);
          if (why) {
            const d = await waitForDecision(taskId, 'command', `[${why}] ${a.command}`);
            if (!d.approved) out = `Denied by human (${why}). Find another way.`;
          }
          if (!out) {
            const { sh } = await import('./util.js');
            const r = await sh(a.command, { cwd, timeoutMs: 5 * 60_000 });
            out = `exit ${r.code}\n${r.out.slice(-8000)}`;
          }
        } else out = 'unknown tool';
        onEvent('tool', `${name} ${a.path || a.command || ''}${out.startsWith('Denied') ? ' (denied)' : ''}`.trim());
      } catch (e) { out = `error: ${e.message}`; }
      messages.push({ role: 'tool', content: out, tool_name: name });
    }
  }
  return { ok: false, text: 'Stopped after 60 steps without finishing.' };
}
