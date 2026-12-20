import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { BRAND } from './brand.js';

export const IS_WIN = process.platform === 'win32';

export const HOME = process.env.MIRMO_HOME || path.join(os.homedir(), BRAND.home);
export const P = {
  home: HOME,
  db: path.join(HOME, 'runtime', 'state.db'),
  config: path.join(HOME, 'config.json'),
  worktrees: path.join(HOME, 'worktrees'),
  logs: path.join(HOME, 'logs'),
  pid: path.join(HOME, 'runtime', 'daemon.pid'),
  tmp: path.join(HOME, 'runtime', 'tmp')
};
for (const d of [HOME, path.dirname(P.db), P.worktrees, P.logs, P.tmp]) fs.mkdirSync(d, { recursive: true });

export const id = (prefix) => `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
export const now = () => Date.now();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const slug = (s, n = 40) =>
  String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, n) || 'task';

// Quote one argument for cmd.exe when we must go through a shell on Windows.
export function winQuote(a) {
  const s = String(a);
  if (s === '') return '""';
  if (!/[\s"&|<>^()%!]/.test(s)) return s;
  return '"' + s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

// Resolve an executable on PATH. Returns absolute path or null.
const whichCache = new Map();
export function which(bin) {
  if (whichCache.has(bin)) return whichCache.get(bin);
  const r = spawnSync(IS_WIN ? 'where' : 'which', [bin], { encoding: 'utf8' });
  const out = r.status === 0 ? r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
  // On Windows prefer .cmd/.exe shims over extensionless npm stubs.
  const hit = IS_WIN ? out.find((l) => /\.(cmd|exe|bat)$/i.test(l)) || out[0] : out[0];
  whichCache.set(bin, hit || null);
  return hit || null;
}

// Spawn a process portably. Prompts go through stdin so no shell quoting issue ever touches them.
export function start(cmd, args = [], opts = {}) {
  const resolved = which(cmd) || cmd;
  const needsShell = IS_WIN && /\.(cmd|bat)$/i.test(resolved);
  const child = needsShell
    ? spawn([winQuote(resolved), ...args.map(winQuote)].join(' '), { ...opts, shell: true, windowsHide: true })
    : spawn(resolved, args, { ...opts, windowsHide: true });
  return child;
}

// Run to completion, capture output.
export function run(cmd, args = [], opts = {}) {
  return new Promise((resolve) => {
    let out = '', err = '';
    let child;
    try {
      child = start(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...(opts.env || {}) } });
    } catch (e) {
      return resolve({ code: 127, out: '', err: String(e.message || e) });
    }
    if (opts.input != null) { child.stdin.write(opts.input); }
    child.stdin.end();
    child.stdout.on('data', (d) => { out += d; opts.onOut && opts.onOut(String(d)); });
    child.stderr.on('data', (d) => { err += d; opts.onErr && opts.onErr(String(d)); });
    let timer;
    if (opts.timeoutMs) timer = setTimeout(() => { try { child.kill(); } catch {} }, opts.timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: 127, out, err: err + String(e.message || e) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out, err }); });
  });
}

// Run a full shell command line (used for project test commands the user configured).
export function sh(line, opts = {}) {
  return new Promise((resolve) => {
    let out = '';
    const child = spawn(line, { cwd: opts.cwd, shell: true, env: { ...process.env, ...(opts.env || {}) }, windowsHide: true });
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, opts.timeoutMs || 15 * 60_000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out }); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: 127, out: out + e.message }); });
  });
}

export const tail = (s, n = 6000) => (s.length > n ? '…' + s.slice(-n) : s);

export function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
export function writeJSON(file, data, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), mode ? { mode } : undefined);
}
