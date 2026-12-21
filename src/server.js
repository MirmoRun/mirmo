import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Projects, Tasks, Events, Checkpoints, Gates, Jobs, Objectives, Stats } from './db.js';
import { createTask, decideGate, stopTask, resumeTask } from './engine.js';
import { providerStatus, runAgent } from './providers.js';
import { listTickets } from './trackers/index.js';
import { fireJob, checkObjective, parseCron, nextRun } from './scheduler.js';
import { loadConfig } from './config.js';
import { BRAND } from './brand.js';

const BOARD = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'board', 'index.html');
const TOKEN = crypto.randomBytes(16).toString('hex');

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
async function readBody(req) {
  let s = '';
  for await (const c of req) { s += c; if (s.length > 1e6) break; }
  try { return JSON.parse(s || '{}'); } catch { return {}; }
}

export function startServer({ port = BRAND.port } = {}) {
  const server = http.createServer(async (req, res) => {
    // Local only: refuse anything that does not look like this machine (blocks DNS rebinding).
    const host = (req.headers.host || '').split(':')[0];
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) return send(res, 403, { error: 'local only' });
    const url = new URL(req.url, `http://${req.headers.host}`);
    const parts = url.pathname.split('/').filter(Boolean);
    try {
      if (req.method === 'GET' && (url.pathname === '/' || !url.pathname.startsWith('/api'))) {
        const html = fs.readFileSync(BOARD, 'utf8').replaceAll('__TOKEN__', TOKEN).replaceAll('__BRAND__', BRAND.name);
        return send(res, 200, html, 'text/html; charset=utf-8');
      }
      if (req.method !== 'GET' && req.headers['x-token'] !== TOKEN) return send(res, 401, { error: 'bad token' });
      const body = req.method === 'GET' ? {} : await readBody(req);
      const r = await route(req.method, parts, url, body, res);
      if (r !== undefined) send(res, 200, r);
    } catch (e) {
      send(res, 400, { error: e.message });
    }
  });
  server.listen(port, '127.0.0.1');
  return server;
}

async function route(method, [, a, b, c], url, body, res) {
  const key = `${method} ${a || ''}${b ? '/:id' : ''}${c ? '/' + c : ''}`;
  switch (key) {
    case 'GET state':
      return {
        brand: BRAND.name, stats: Stats.summary(), projects: Projects.list(), tasks: Tasks.list({ limit: 150 }),
        gates: Gates.pending(), jobs: Jobs.list().map((j) => ({ ...j, next: safeNext(j.cron) })),
        objectives: Objectives.list(), activity: Events.recent(40), config: { defaultProvider: loadConfig().defaultProvider, trackers: Object.keys(loadConfig().trackers) }
      };
    case 'GET providers': return providerStatus();
    case 'GET tasks/:id': {
      const t = Tasks.get(b); if (!t) throw new Error('no such task');
      return { task: t, events: Events.since(b, 0, 5000), checkpoints: Checkpoints.list(b), gates: Gates.forTask(b), children: Tasks.children(b) };
    }
    case 'GET tasks/:id/stream': return stream(b, Number(url.searchParams.get('after') || 0), res);
    case 'POST tasks': {
      const p = Projects.get(body.project); if (!p) throw new Error('pick a project');
      const team = body.team ? Math.min(6, Math.max(2, Number(body.team) || 3)) : undefined;
      return createTask({ project: p, goal: body.goal, ticket: body.ticket, provider: body.provider, model: body.model, team });
    }
    case 'POST tasks/:id/stop': return stopTask(b);
    case 'POST tasks/:id/resume': return resumeTask(b);
    case 'POST gates/:id': return decideGate(b, !!body.approved, body.note);
    case 'GET tickets': {
      const p = Projects.get(url.searchParams.get('project')); if (!p) throw new Error('pick a project');
      const tracker = url.searchParams.get('tracker') || p.tracker || 'github';
      return listTickets(tracker, { scope: url.searchParams.get('scope') || p.tracker_scope, cwd: p.path });
    }
    case 'POST projects/:id': {
      const allowed = ['provider', 'model', 'review_provider', 'tracker', 'tracker_scope', 'test_cmd', 'gates', 'base_branch'];
      return Projects.update(b, Object.fromEntries(Object.entries(body).filter(([k]) => allowed.includes(k))));
    }
    case 'POST jobs': {
      const p = Projects.get(body.project); if (!p) throw new Error('pick a project');
      parseCron(body.cron);
      return Jobs.add({ project_id: p.id, name: body.name || body.prompt.slice(0, 40), cron: body.cron, prompt: body.prompt, provider: body.provider });
    }
    case 'POST jobs/:id/run': return fireJob(Jobs.get(b));
    case 'POST jobs/:id/toggle': { const j = Jobs.get(b); Jobs.set(b, { enabled: j.enabled ? 0 : 1 }); return Jobs.get(b); }
    case 'DELETE jobs/:id': Jobs.remove(b); return { ok: true };
    case 'POST objectives': {
      const p = Projects.get(body.project); if (!p) throw new Error('pick a project');
      return Objectives.add({ project_id: p.id, title: body.title, body: body.body, cadence_min: Number(body.cadence_min) || 360 });
    }
    case 'GET objectives/:id': return { objective: Objectives.get(b), receipts: Objectives.receipts(b, 30) };
    case 'POST objectives/:id/check': return checkObjective(Objectives.get(b));
    case 'POST objectives/:id/toggle': { const o = Objectives.get(b); Objectives.set(b, { status: o.status === 'active' ? 'paused' : 'active' }); return Objectives.get(b); }
    case 'POST chat': {
      const p = Projects.get(body.project);
      const r = await runAgent({ provider: body.provider, model: body.model, prompt: body.prompt, cwd: p?.path || process.cwd(), mode: 'read', sessionId: body.sessionId });
      return r;
    }
    default: throw new Error(`unknown route ${key}`);
  }
}
const safeNext = (c) => { try { return nextRun(c)?.getTime() || null; } catch { return null; } };

function stream(taskId, after, res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
  let last = after;
  const push = () => {
    for (const e of Events.since(taskId, last, 500)) { last = e.id; res.write(`data: ${JSON.stringify(e)}\n\n`); }
    const t = Tasks.get(taskId);
    res.write(`event: task\ndata: ${JSON.stringify({ status: t?.status, stage: t?.stage, pr_url: t?.pr_url, branch: t?.branch, cost_usd: t?.cost_usd, checkpoints: Checkpoints.list(taskId).length, gates: Gates.pending(taskId) })}\n\n`);
  };
  push();
  const iv = setInterval(push, 800);
  res.on('close', () => clearInterval(iv));
  return undefined;
}
