import { Jobs, Objectives, Projects, Tasks, Events, Gates } from './db.js';
import { syncRemote } from './remote.js';
import { createTask, runTask } from './engine.js';
import { runAgent } from './providers.js';
import { loadConfig } from './config.js';
import { git } from './git.js';

// ---------- 5-field cron: minute hour day-of-month month day-of-week. Supports * , - / and names.
const NAMES = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12, sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const ALIASES = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@nightly': '0 2 * * *', '@weekly': '0 9 * * 1', '@monthly': '0 0 1 * *' };
const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

export function parseCron(expr) {
  const e = ALIASES[String(expr).trim().toLowerCase()] || String(expr).trim();
  const parts = e.split(/\s+/);
  if (parts.length !== 5) throw new Error(`Cron needs 5 fields: "${expr}"`);
  return parts.map((p, i) => field(p.toLowerCase(), ...RANGES[i]));
}
function field(p, lo, hi) {
  const set = new Set();
  for (const chunk of p.split(',')) {
    const [rng, stepS] = chunk.split('/');
    const step = stepS ? Number(stepS) : 1;
    let a, b;
    if (rng === '*') { a = lo; b = hi; }
    else {
      const [x, y] = rng.split('-').map((v) => (v in NAMES ? NAMES[v] : Number(v)));
      a = x; b = y ?? (stepS ? hi : x);
    }
    if ([a, b, step].some((n) => !Number.isFinite(n)) || a < lo || b > hi || step < 1) throw new Error(`Bad cron field "${p}"`);
    for (let v = a; v <= b; v += step) set.add(v);
  }
  return set;
}
export function cronMatches(expr, d = new Date()) {
  const [mi, ho, dom, mo, dow] = parseCron(expr);
  const wd = d.getDay();
  const domAny = dom.size === 31, dowAny = dow.size >= 7;
  const dayOk = domAny || dowAny ? dom.has(d.getDate()) && (dow.has(wd) || (wd === 0 && dow.has(7))) : dom.has(d.getDate()) || dow.has(wd) || (wd === 0 && dow.has(7));
  return mi.has(d.getMinutes()) && ho.has(d.getHours()) && mo.has(d.getMonth() + 1) && dayOk;
}
export function nextRun(expr, from = new Date()) {
  const d = new Date(from); d.setSeconds(0, 0); d.setMinutes(d.getMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i++) { if (cronMatches(expr, d)) return d; d.setMinutes(d.getMinutes() + 1); }
  return null;
}

// ---------- jobs: each run becomes a normal task (same gates, same PR flow).
export async function fireJob(job) {
  const project = Projects.get(job.project_id);
  if (!project) return null;
  Jobs.set(job.id, { last_run: Date.now() });
  return createTask({ project, goal: job.prompt, provider: job.provider, job_id: job.id });
}

// ---------- objectives: observe → decide → act, leaves a receipt every time.
export async function checkObjective(obj) {
  const project = Projects.get(obj.project_id);
  if (!project) return null;
  const tasks = Tasks.list({ limit: 500 }).filter((t) => t.objective_id === obj.id).slice(0, 15);
  const commits = (await git(project.path, 'log', '--oneline', '-n', '20')).out;
  const prior = Objectives.receipts(obj.id, 3).map((r) => `${new Date(r.ts).toISOString()} [${r.health}] ${r.decide}`).join('\n');
  const prompt = `You are the worker for a long-running engineering objective. Observe, decide, then choose at most one action.

Objective: ${obj.title}
${obj.body || ''}

Tasks already attached:
${tasks.map((t) => `- [${t.status}] ${t.title}${t.pr_url ? ' ' + t.pr_url : ''}`).join('\n') || '(none)'}

Recent commits:
${commits || '(none)'}

Your previous receipts:
${prior || '(none)'}

You may read the repository. Do not edit files.
Answer with JSON only, no prose, exactly this shape:
{"health":"on-track|at-risk|off-track","observe":"what you see","decide":"what should happen next and why","act":{"type":"none|task","title":"short task title","goal":"precise goal for a coding agent"}}
Only create a task if no attached task already covers it and nothing is waiting for a human.`;
  const r = await runAgent({ provider: project.provider, prompt, cwd: project.path, mode: 'read' });
  let out;
  try { out = JSON.parse((r.text.match(/\{[\s\S]*\}/) || [''])[0]); } catch { out = null; }
  if (!r.ok || !out) {
    Objectives.set(obj.id, { last_check: Date.now(), last_note: 'check failed: ' + String(r.text).slice(0, 300) });
    return null;
  }
  const health = ['on-track', 'at-risk', 'off-track'].includes(out.health) ? out.health : 'at-risk';
  let act = 'no action';
  if (out.act?.type === 'task' && out.act.goal) {
    const t = await createTask({ project, goal: out.act.goal, objective_id: obj.id });
    if (out.act.title) Tasks.set(t.id, { title: String(out.act.title).slice(0, 200) });
    act = `created task ${t.id}: ${out.act.title || out.act.goal}`;
  }
  Objectives.receipt(obj.id, { health, observe: out.observe, decide: out.decide, act });
  Objectives.set(obj.id, { health, last_check: Date.now(), last_note: out.decide });
  return { health, ...out, act };
}

// ---------- daemon loop
export function startRunner({ onTick } = {}) {
  const running = new Set();
  let lastMinute = -1, stopped = false;
  const recovered = Tasks.recoverOrphans();
  // Command gates whose agent process died with the old runner can never be answered: close them.
  for (const g of Gates.pending()) if (g.kind === 'command' && Tasks.get(g.task_id)?.status === 'queued') Gates.decide(g.id, false, 'runner restarted, the agent will ask again');
  if (recovered) console.log(`Resumed ${recovered} task(s) from checkpoints.`);

  async function tick() {
    if (stopped) return;
    syncRemote().catch(() => {});
    const cfg = loadConfig();
    while (running.size < cfg.maxParallel) {
      const t = Tasks.claimNext();
      if (!t) break;
      running.add(t.id);
      runTask(t.id)
        .catch((e) => Events.add(t.id, 'error', e.message))
        .finally(() => running.delete(t.id));
    }
    const d = new Date();
    const minute = Math.floor(d.getTime() / 60000);
    if (minute !== lastMinute) {
      lastMinute = minute;
      for (const j of Jobs.list()) {
        if (!j.enabled) continue;
        try { if (cronMatches(j.cron, d)) await fireJob(j); } catch (e) { console.error(`job ${j.id}: ${e.message}`); }
      }
      for (const o of Objectives.list()) {
        if (o.status !== 'active') continue;
        if (!o.last_check || Date.now() - o.last_check >= o.cadence_min * 60000) {
          Objectives.set(o.id, { last_check: Date.now() });
          checkObjective(o).catch((e) => Objectives.set(o.id, { last_note: 'check failed: ' + e.message }));
        }
      }
    }
    onTick && onTick(running);
  }
  const timer = setInterval(tick, 1000);
  tick();
  return { stop() { stopped = true; clearInterval(timer); }, running };
}
