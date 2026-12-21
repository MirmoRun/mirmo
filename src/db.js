import { DatabaseSync } from 'node:sqlite';
import { P, id, now } from './util.js';

export const db = new DatabaseSync(P.db);
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, name TEXT UNIQUE, path TEXT, base_branch TEXT, provider TEXT, model TEXT,
  review_provider TEXT, tracker TEXT, tracker_scope TEXT, test_cmd TEXT, gates TEXT, created_at INTEGER
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, project_id TEXT, title TEXT, goal TEXT, ticket_ref TEXT, ticket_url TEXT,
  provider TEXT, model TEXT, status TEXT, stage TEXT, branch TEXT, worktree TEXT, pr_url TEXT,
  session_id TEXT, attempts INTEGER DEFAULT 0, cost_usd REAL DEFAULT 0, error TEXT, objective_id TEXT,
  job_id TEXT, pid INTEGER, created_at INTEGER, updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, ts INTEGER, kind TEXT, text TEXT
);
CREATE INDEX IF NOT EXISTS events_task ON events(task_id, id);
CREATE TABLE IF NOT EXISTS checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, ts INTEGER, stage TEXT, state TEXT
);
CREATE TABLE IF NOT EXISTS gates (
  id TEXT PRIMARY KEY, task_id TEXT, ts INTEGER, kind TEXT, detail TEXT, status TEXT, decided_at INTEGER, note TEXT
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY, project_id TEXT, name TEXT, cron TEXT, prompt TEXT, provider TEXT,
  enabled INTEGER DEFAULT 1, last_run INTEGER, created_at INTEGER
);
CREATE TABLE IF NOT EXISTS objectives (
  id TEXT PRIMARY KEY, project_id TEXT, title TEXT, body TEXT, cadence_min INTEGER, health TEXT,
  last_check INTEGER, last_note TEXT, status TEXT DEFAULT 'active', created_at INTEGER
);
CREATE TABLE IF NOT EXISTS receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, objective_id TEXT, ts INTEGER, health TEXT, observe TEXT, decide TEXT, act TEXT
);
`);
// v2: team runs. A team task splits work into sub tasks (kind "sub", parent_id = team id).
for (const col of ["parent_id TEXT", "kind TEXT DEFAULT 'task'"]) {
  try { db.exec(`ALTER TABLE tasks ADD COLUMN ${col}`); } catch {}
}

const q = (sql) => db.prepare(sql);

// ---------- projects
export const Projects = {
  add(p) {
    const row = { id: id('prj'), created_at: now(), gates: JSON.stringify(p.gates || {}), ...p };
    row.gates = typeof p.gates === 'string' ? p.gates : JSON.stringify(p.gates || { plan: false, push: false, merge: true });
    q(`INSERT INTO projects (id,name,path,base_branch,provider,model,review_provider,tracker,tracker_scope,test_cmd,gates,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, row.name, row.path, row.base_branch, row.provider, row.model || null,
      row.review_provider || null, row.tracker || null, row.tracker_scope || null, row.test_cmd || null, row.gates, row.created_at);
    return Projects.get(row.id);
  },
  update(pid, fields) {
    for (const [k, v] of Object.entries(fields)) {
      if (!/^[a-z_]+$/.test(k)) continue;
      q(`UPDATE projects SET ${k} = ? WHERE id = ?`).run(k === 'gates' && typeof v !== 'string' ? JSON.stringify(v) : v, pid);
    }
    return Projects.get(pid);
  },
  get(key) { return parseProject(q(`SELECT * FROM projects WHERE id = ? OR name = ?`).get(key, key)); },
  byPath(p) { return parseProject(q(`SELECT * FROM projects WHERE path = ?`).get(p)); },
  list() { return q(`SELECT * FROM projects ORDER BY created_at`).all().map(parseProject); },
  remove(pid) { q(`DELETE FROM projects WHERE id = ?`).run(pid); }
};
function parseProject(r) {
  if (!r) return null;
  return { ...r, gates: safe(r.gates, {}) };
}
const safe = (s, f) => { try { return JSON.parse(s); } catch { return f; } };

// ---------- tasks
export const Tasks = {
  add(t) {
    const row = { id: id('tsk'), status: 'queued', stage: 'prepare', created_at: now(), updated_at: now(), ...t };
    q(`INSERT INTO tasks (id,project_id,title,goal,ticket_ref,ticket_url,provider,model,status,stage,objective_id,job_id,parent_id,kind,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, row.project_id, row.title, row.goal, row.ticket_ref || null,
      row.ticket_url || null, row.provider, row.model || null, row.status, row.stage, row.objective_id || null,
      row.job_id || null, row.parent_id || null, row.kind || 'task', row.created_at, row.updated_at);
    Events.add(row.id, 'info', `Task created: ${row.title}`);
    return Tasks.get(row.id);
  },
  get(tid) { return q(`SELECT * FROM tasks WHERE id = ?`).get(tid) || null; },
  set(tid, fields) {
    fields.updated_at = now();
    for (const [k, v] of Object.entries(fields)) {
      if (!/^[a-z_]+$/.test(k)) continue;
      q(`UPDATE tasks SET ${k} = ? WHERE id = ?`).run(v ?? null, tid);
    }
    return Tasks.get(tid);
  },
  list({ project_id, status, limit = 200 } = {}) {
    let sql = `SELECT * FROM tasks WHERE 1=1`; const a = [];
    if (project_id) { sql += ` AND project_id = ?`; a.push(project_id); }
    if (status) { sql += ` AND status = ?`; a.push(status); }
    sql += ` ORDER BY created_at DESC LIMIT ?`; a.push(limit);
    return q(sql).all(...a);
  },
  children(parent_id) { return q(`SELECT * FROM tasks WHERE parent_id = ? ORDER BY rowid`).all(parent_id); },
  // Claim one specific queued task (a team claims its own parts).
  claim(tid) {
    return q(`UPDATE tasks SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued'`).run(now(), tid).changes > 0;
  },
  claimNext() {
    // Atomic claim so two runners never pick the same task.
    // Team parts are run by their team's crew stage, never picked up on their own.
    const t = q(`SELECT id FROM tasks WHERE status = 'queued' AND COALESCE(kind, 'task') != 'sub' ORDER BY created_at LIMIT 1`).get();
    if (!t) return null;
    const r = q(`UPDATE tasks SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued'`).run(now(), t.id);
    return r.changes ? Tasks.get(t.id) : null;
  },
  // Called at daemon start: anything left "running" by a closed laptop goes back to the queue and resumes from its checkpoint.
  recoverOrphans() {
    return q(`UPDATE tasks SET status = 'queued', pid = NULL WHERE status = 'running'`).run().changes;
  }
};

// ---------- events
export const Events = {
  add(task_id, kind, text) {
    q(`INSERT INTO events (task_id, ts, kind, text) VALUES (?,?,?,?)`).run(task_id, now(), kind, String(text).slice(0, 20000));
  },
  since(task_id, after = 0, limit = 2000) {
    return q(`SELECT * FROM events WHERE task_id = ? AND id > ? ORDER BY id LIMIT ?`).all(task_id, after, limit);
  },
  recent(limit = 50) {
    return q(`SELECT e.*, t.title FROM events e LEFT JOIN tasks t ON t.id = e.task_id ORDER BY e.id DESC LIMIT ?`).all(limit);
  }
};

// ---------- checkpoints
export const Checkpoints = {
  save(task_id, stage, state) {
    q(`INSERT INTO checkpoints (task_id, ts, stage, state) VALUES (?,?,?,?)`).run(task_id, now(), stage, JSON.stringify(state || {}));
  },
  last(task_id) {
    const r = q(`SELECT * FROM checkpoints WHERE task_id = ? ORDER BY id DESC LIMIT 1`).get(task_id);
    return r ? { ...r, state: safe(r.state, {}) } : null;
  },
  list(task_id) { return q(`SELECT id, ts, stage, length(state) AS bytes FROM checkpoints WHERE task_id = ? ORDER BY id`).all(task_id); }
};

// ---------- gates
export const Gates = {
  open(task_id, kind, detail) {
    const g = { id: id('gate'), task_id, ts: now(), kind, detail: String(detail).slice(0, 8000), status: 'pending' };
    q(`INSERT INTO gates (id,task_id,ts,kind,detail,status) VALUES (?,?,?,?,?,?)`).run(g.id, g.task_id, g.ts, g.kind, g.detail, g.status);
    Events.add(task_id, 'gate', `Waiting for approval (${kind}): ${String(detail).slice(0, 300)}`);
    return g;
  },
  get(gid) { return q(`SELECT * FROM gates WHERE id = ?`).get(gid) || null; },
  decide(gid, approved, note) {
    const g = Gates.get(gid);
    if (!g || g.status !== 'pending') return g;
    q(`UPDATE gates SET status = ?, decided_at = ?, note = ? WHERE id = ?`).run(approved ? 'approved' : 'denied', now(), note || null, gid);
    Events.add(g.task_id, 'gate', `${approved ? 'Approved' : 'Denied'} (${g.kind})${note ? ': ' + note : ''}`);
    return Gates.get(gid);
  },
  pending(task_id) {
    return task_id
      ? q(`SELECT * FROM gates WHERE status = 'pending' AND task_id = ? ORDER BY ts`).all(task_id)
      : q(`SELECT g.*, t.title FROM gates g LEFT JOIN tasks t ON t.id = g.task_id WHERE g.status = 'pending' ORDER BY g.ts`).all();
  },
  forTask(task_id) { return q(`SELECT * FROM gates WHERE task_id = ? ORDER BY ts`).all(task_id); }
};

// ---------- jobs
export const Jobs = {
  add(j) {
    const row = { id: id('job'), created_at: now(), enabled: 1, ...j };
    q(`INSERT INTO jobs (id,project_id,name,cron,prompt,provider,enabled,last_run,created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(row.id, row.project_id, row.name, row.cron, row.prompt, row.provider || null, row.enabled, row.last_run || null, row.created_at);
    return Jobs.get(row.id);
  },
  get(jid) { return q(`SELECT * FROM jobs WHERE id = ?`).get(jid) || null; },
  list() { return q(`SELECT * FROM jobs ORDER BY created_at`).all(); },
  set(jid, f) { for (const [k, v] of Object.entries(f)) if (/^[a-z_]+$/.test(k)) q(`UPDATE jobs SET ${k} = ? WHERE id = ?`).run(v, jid); },
  remove(jid) { q(`DELETE FROM jobs WHERE id = ?`).run(jid); }
};

// ---------- objectives
export const Objectives = {
  add(o) {
    const row = { id: id('obj'), created_at: now(), health: 'on-track', status: 'active', ...o };
    q(`INSERT INTO objectives (id,project_id,title,body,cadence_min,health,status,created_at) VALUES (?,?,?,?,?,?,?,?)`)
      .run(row.id, row.project_id, row.title, row.body || '', row.cadence_min || 360, row.health, row.status, row.created_at);
    return Objectives.get(row.id);
  },
  get(oid) { return q(`SELECT * FROM objectives WHERE id = ?`).get(oid) || null; },
  list() { return q(`SELECT * FROM objectives ORDER BY created_at`).all(); },
  set(oid, f) { for (const [k, v] of Object.entries(f)) if (/^[a-z_]+$/.test(k)) q(`UPDATE objectives SET ${k} = ? WHERE id = ?`).run(v, oid); },
  receipt(oid, r) {
    q(`INSERT INTO receipts (objective_id, ts, health, observe, decide, act) VALUES (?,?,?,?,?,?)`)
      .run(oid, now(), r.health, r.observe || '', r.decide || '', r.act || '');
  },
  receipts(oid, limit = 20) { return q(`SELECT * FROM receipts WHERE objective_id = ? ORDER BY id DESC LIMIT ?`).all(oid, limit); }
};

export const Stats = {
  summary() {
    const day = now() - 86400_000;
    return {
      tasks: q(`SELECT COUNT(*) n FROM tasks`).get().n,
      running: q(`SELECT COUNT(*) n FROM tasks WHERE status = 'running'`).get().n,
      waiting: q(`SELECT COUNT(*) n FROM gates WHERE status = 'pending'`).get().n,
      prs24h: q(`SELECT COUNT(*) n FROM tasks WHERE pr_url IS NOT NULL AND updated_at > ?`).get(day).n,
      done24h: q(`SELECT COUNT(*) n FROM tasks WHERE status = 'done' AND updated_at > ?`).get(day).n,
      cost: q(`SELECT COALESCE(SUM(cost_usd),0) c FROM tasks`).get().c
    };
  }
};
