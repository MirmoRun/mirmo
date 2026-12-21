import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { BRAND } from './brand.js';
import { P, run, sleep, IS_WIN } from './util.js';
import { Projects, Tasks, Events, Checkpoints, Gates, Jobs, Objectives, Stats } from './db.js';
import { loadConfig, patchConfig } from './config.js';
import { PROVIDERS, resolveProvider, providerStatus, runAgent } from './providers.js';
import { createTask, runTask, decideGate, stopTask, resumeTask, reviewPR } from './engine.js';
import { listTickets, trackerWhoami } from './trackers/index.js';
import { startRunner, parseCron, nextRun, checkObjective, fireJob } from './scheduler.js';
import { startServer } from './server.js';
import * as G from './git.js';

const C = { dim: (s) => `\x1b[2m${s}\x1b[0m`, b: (s) => `\x1b[1m${s}\x1b[0m`, g: (s) => `\x1b[32m${s}\x1b[0m`, y: (s) => `\x1b[33m${s}\x1b[0m`, r: (s) => `\x1b[31m${s}\x1b[0m`, c: (s) => `\x1b[36m${s}\x1b[0m` };
const N = BRAND.cli;

const BOOL = new Set(['bg', 'all', 'post', 'write', 'no-open', 'follow', 'f', 'h', 'help']);
function parse(argv) {
  const pos = [], fl = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      if (v !== undefined) fl[k] = v;
      else if (BOOL.has(k)) fl[k] = true;
      else if (argv[i + 1] && !argv[i + 1].startsWith('-')) fl[k] = argv[++i];
      else fl[k] = true;
    } else if (/^-[a-zA-Z]$/.test(a)) {
      const k = a[1];
      if (BOOL.has(k)) fl[k] = true;
      else if (argv[i + 1] && !argv[i + 1].startsWith('-')) fl[k] = argv[++i]; else fl[k] = true;
    } else pos.push(a);
  }
  return { pos, fl };
}

const HELP = `${C.b(BRAND.name)} ${C.dim('· coding agents from ticket to reviewed PR, on your machine')}

${C.b('Start')}
  ${N} init                         register the current repo
  ${N} doctor                       check providers, git, gh, trackers
  ${N} board                        start the runner + open the local board

${C.b('Work')}
  ${N} run "<goal>"                 new task: plan, code, test, commit, PR, review
  ${N} run --ticket ENG-42          start from a Linear / Jira / GitHub ticket
  ${N} team "<goal>" [--agents 3]   v2: split it, agents build the parts in parallel, one PR
  ${N} tasks                        list tasks
  ${N} show <task>                  task log, checkpoints, gates
  ${N} resume <task> | stop <task>
  ${N} gates                        what waits for you
  ${N} approve <gate> [--note ..]   / deny <gate> [--note ..]
  ${N} tickets [--tracker linear]   open tickets for this repo
  ${N} review <pr-number>           first-pass review of any PR
  ${N} remote on | off              approve gates from your phone ($MIRMO holders)

${C.b('Chat')}
  ${N} -p "<prompt>"                one-shot with the default provider
  ${N} claude|codex|gemini|ollama -p "<prompt>"   (aliases c x g o)

${C.b('Automate')}
  ${N} job add "<cron>" "<prompt>"  scheduled task (cron or @daily @weekly @nightly)
  ${N} job list | run <job> | rm <job>
  ${N} goal add "<title>" [--every 6h] [--body ..]   objective with its own worker
  ${N} goal list | check <goal> | log <goal>

${C.b('Connect')}
  ${N} connect linear               personal API key
  ${N} connect jira                 site + email + API token
  ${N} connect github               uses your gh login
  ${N} config set <key> <value>     defaultProvider, maxParallel, testRetries
  ${N} project set <key> <value>    provider, model, review_provider, tracker, tracker_scope, test_cmd, base_branch
  ${N} gate on|off plan|push        pause before coding / before pushing

Flags: -P provider (c|x|g|o) · -m model · --bg (queue, let the board run it)
State: ${P.home}`;

export async function main(argv) {
  const { pos, fl } = parse(argv);
  const cmd = pos[0];
  const prov = resolveProvider(cmd);
  if (prov) return chat(prov, fl.p || fl.prompt || pos.slice(1).join(' '), fl);
  if (!cmd && (fl.p || fl.prompt)) return chat(resolveProvider(fl.P) || loadConfig().defaultProvider, fl.p || fl.prompt, fl);
  if (!cmd || cmd === 'help' || fl.h || fl.help) return console.log(HELP);
  const fn = COMMANDS[cmd];
  if (!fn) throw new Error(`Unknown command "${cmd}". Run: ${N} help`);
  return fn(pos.slice(1), fl);
}

async function currentProject(required = true) {
  const root = await G.repoRoot(process.cwd());
  const p = root ? Projects.byPath(root) : null;
  if (!p && required) throw new Error(root ? `This repo is not registered. Run: ${N} init` : 'Not inside a git repository.');
  return p;
}
async function pickProject(fl) {
  if (fl.project) { const p = Projects.get(fl.project); if (!p) throw new Error(`No project "${fl.project}"`); return p; }
  return currentProject();
}

// One readline for the whole process, so piped answers are never dropped between questions.
let RL = null;
const lineQueue = [], waiters = [];
function rl() {
  if (RL) return RL;
  RL = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
  // Hide what is typed for secrets (only matters in a real terminal, pipes do not echo).
  if (typeof RL._writeToOutput === 'function') {
    const write = RL._writeToOutput.bind(RL);
    RL._writeToOutput = (s) => { if (!RL.muted) write(s); };
  }
  RL.on('line', (l) => { const w = waiters.shift(); w ? w(l) : lineQueue.push(l); });
  RL.on('close', () => { while (waiters.length) waiters.shift()(''); });
  return RL;
}
async function ask(q, def = '', secret = false) {
  rl();
  process.stdout.write(`${q}${def ? C.dim(` (${def})`) : ''}: `);
  RL.muted = secret;
  const a = lineQueue.length ? lineQueue.shift() : await new Promise((r) => waiters.push(r));
  RL.muted = false;
  if (!process.stdin.isTTY || secret) process.stdout.write((secret ? '' : a) + '\n');
  return a.trim() || def;
}
function closeAsk() { if (RL) { RL.close(); RL = null; } }
const askSecret = (q) => ask(q, '', true);

const fmtAgo = (ts) => { if (!ts) return '-'; const s = Math.round((Date.now() - ts) / 1000); return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`; };
const color = (st) => ({ done: C.g, failed: C.r, stopped: C.dim, waiting: C.y, running: C.c, queued: C.dim }[st] || ((x) => x))(st);
const findTask = (k) => {
  if (!k) throw new Error(`Usage: ${N} show|resume|stop <task>`);
  const t = Tasks.get(k) || Tasks.list({ limit: 1000 }).find((x) => x.id.endsWith(k));
  if (!t) throw new Error(`No task "${k}"`);
  return t;
};
const findGate = (k) => { if (!k) throw new Error(`Usage: ${N} approve|deny <gate>`); return Gates.get(k) || Gates.pending().find((g) => g.id.endsWith(k)); };

// Foreground run: stream the log, ask gate questions right here in the terminal.
async function foreground(taskId) {
  let done = false;
  const asked = new Set(), last = new Map();
  const ids = () => [taskId, ...Tasks.children(taskId).map((k) => k.id)];
  const label = (id) => { if (id === taskId) return ''; const k = Tasks.get(id); return C.dim(`[${(k?.title || '').split(' ')[0]}] `); };
  const flush = () => {
    const evs = [];
    for (const id of ids()) for (const e of Events.since(id, last.get(id) || 0)) { last.set(id, e.id); evs.push(e); }
    for (const e of evs.sort((a, b) => a.id - b.id)) printEvent(e, label(e.task_id));
  };
  const printer = setInterval(flush, 300);
  const gater = (async () => {
    while (!done) {
      for (const g of ids().flatMap((id) => Gates.pending(id))) {
        if (asked.has(g.id)) continue;
        asked.add(g.id);
        await sleep(350);
        console.log(`\n${C.y('⏸  approval needed')} ${C.b(g.kind)}\n${g.detail}\n`);
        const R = await import('./remote.js');
        if (!process.stdin.isTTY && R.remoteInfo()) { console.log(C.dim('  waiting for a decision from your phone')); continue; }
        const a = (await ask(`Approve? y = yes, n = no, or type a note to send back`, 'n')).trim();
        if (Gates.get(g.id)?.status !== 'pending') { console.log(C.dim('  already decided from your phone')); continue; }
        const yes = /^y(es)?$/i.test(a);
        const note = !yes && !/^no?$/i.test(a) ? a : undefined;
        decideGate(g.id, yes, note);
      }
      await sleep(400);
    }
  })();
  while (true) {
    const t = await runTask(taskId);
    if (t.status === 'waiting') {
      while (Tasks.get(taskId).status === 'waiting') await sleep(500);
      if (Tasks.get(taskId).status === 'queued') { Tasks.set(taskId, { status: 'running' }); continue; }
    }
    break;
  }
  done = true; await sleep(400); clearInterval(printer); closeAsk();
  flush();
  await gater;
  const t = Tasks.get(taskId);
  console.log(`\n${C.b(t.id)} ${color(t.status)}${t.pr_url ? '  ' + C.c(t.pr_url) : ''}${t.error ? '  ' + C.r(t.error) : ''}`);
  if (t.status === 'failed') process.exitCode = 1;
}
function printEvent(e, prefix = '') {
  const k = { stage: C.c('●'), tool: C.dim('›'), agent: ' ', error: C.r('✗'), gate: C.y('⏸'), plan: C.b('plan'), review: C.b('review'), info: C.dim('·'), log: C.dim('·') }[e.kind] || '·';
  const text = e.kind === 'tool' || e.kind === 'log' ? C.dim(e.text) : e.text;
  console.log(`${k} ${prefix}${text}`);
}

async function chat(provider, prompt, fl) {
  if (!prompt) throw new Error(`Usage: ${N} ${provider} -p "<prompt>"`);
  const p = await currentProject(false);
  const r = await runAgent({
    provider, model: fl.m || fl.model, prompt, cwd: p?.path || process.cwd(), mode: fl.write ? 'code' : 'read',
    onEvent: (k, t) => { if (k === 'tool') console.log(C.dim('› ' + t)); else if (k === 'error') console.log(C.r(t)); }
  });
  console.log(r.text);
  if (!r.ok) process.exitCode = 1;
}

const COMMANDS = {
  async init(_pos, fl) {
    const root = await G.repoRoot(process.cwd());
    if (!root) throw new Error('Run this inside a git repository.');
    const existing = Projects.byPath(root);
    const st = await providerStatus();
    const installed = Object.entries(st).filter(([, v]) => v.installed).map(([k]) => k);
    console.log(`${C.b(BRAND.name)} init ${C.dim(root)}\n`);
    for (const [k, v] of Object.entries(st)) console.log(`  ${v.installed ? C.g('✓') : C.dim('·')} ${v.label}`);
    if (!installed.length) console.log(C.y('\n  No agent found. Install one first, for example: npm i -g @anthropic-ai/claude-code'));
    const name = fl.name || (existing?.name) || path.basename(root);
    const provider = resolveProvider(fl.P) || existing?.provider || installed[0] || 'claude';
    const base = fl.base || existing?.base_branch || (await G.defaultBranch(root));
    const test_cmd = fl.test ?? existing?.test_cmd ?? guessTest(root);
    const tracker = fl.tracker || existing?.tracker || Object.keys(loadConfig().trackers)[0] || ((await G.hasRemote(root)) ? 'github' : null);
    const p = existing
      ? Projects.update(existing.id, { provider, base_branch: base, test_cmd, tracker })
      : Projects.add({ name: uniqueName(name), path: root, base_branch: base, provider, test_cmd, tracker, gates: { plan: false, push: false } });
    console.log(`\n${C.g('✓')} ${existing ? 'updated' : 'registered'} ${C.b(p.name)}
  agent     ${p.provider}
  base      ${p.base_branch}
  tests     ${p.test_cmd || C.dim('none (set with: ' + N + ' project set test_cmd "npm test")')}
  tickets   ${p.tracker || C.dim('none (' + N + ' connect linear|jira|github)')}
  gates     destructive commands always ask · ${N} gate on plan to approve plans first

Next: ${C.c(`${N} run "your goal"`)} or ${C.c(`${N} board`)}`);
  },

  async doctor() {
    const st = await providerStatus();
    console.log(C.b('Agents'));
    for (const [, v] of Object.entries(st)) console.log(`  ${v.installed ? C.g('✓') : C.r('✗')} ${v.label} ${C.dim(v.path || '')}`);
    console.log(C.b('Tools'));
    const gitv = await run('git', ['--version']);
    console.log(`  ${gitv.code === 0 ? C.g('✓') : C.r('✗')} git ${C.dim(gitv.out.trim())}`);
    console.log(`  ${(await G.ghReady()) ? C.g('✓') : C.y('!')} gh ${(await G.ghReady()) ? 'logged in' : C.dim('not logged in: gh auth login (needed for PRs)')}`);
    const [maj, min] = process.versions.node.split('.').map(Number);
    console.log(`  ${maj > 22 || (maj === 22 && min >= 13) ? C.g('✓') : C.r('✗')} node ${process.versions.node}`);
    console.log(C.b('Trackers'));
    const p = await currentProject(false);
    for (const tr of ['linear', 'jira', 'github']) {
      try { const w = await trackerWhoami(tr, p?.path || process.cwd()); console.log(`  ${C.g('✓')} ${tr} ${C.dim(w.name || '')}`); }
      catch (e) { console.log(`  ${C.dim('·')} ${tr} ${C.dim(e.message)}`); }
    }
  },

  async board(_pos, fl) {
    const port = Number(fl.port) || BRAND.port;
    startServer({ port });
    startRunner();
    fs.writeFileSync(P.pid, String(process.pid));
    const url = `http://127.0.0.1:${port}`;
    console.log(`${C.b(BRAND.name)} board ${C.c(url)}  ${C.dim('runner on · Ctrl+C to stop, tasks resume from their checkpoint next time')}`);
    if (!fl['no-open']) openUrl(url);
    const bye = () => { try { fs.rmSync(P.pid, { force: true }); } catch {} process.exit(0); };
    process.on('SIGINT', bye); process.on('SIGTERM', bye);
    await new Promise(() => {});
  },
  async daemon(pos, fl) { return COMMANDS.board(pos, { ...fl, 'no-open': true }); },

  async run(pos, fl) {
    const project = await pickProject(fl);
    let team = fl.team ?? fl.agents;
    if (typeof team === 'string' && !/^\d+$/.test(team)) { pos.push(team); team = true; } // --team "goal"
    if (team === true) team = 3;
    if (team !== undefined && (Number(team) < 2 || Number(team) > 6)) throw new Error('A team has 2 to 6 agents');
    const goal = pos.join(' ').trim() || undefined;
    if (!goal && !fl.ticket) throw new Error(`Usage: ${N} run "<goal>"  or  ${N} run --ticket ENG-42`);
    const t = await createTask({ project, goal, ticket: fl.ticket, provider: fl.P || fl.provider, model: fl.m || fl.model, team });
    console.log(`${C.g('✓')} ${C.b(t.id)} ${t.title} ${C.dim(`· ${t.provider}${t.model ? '/' + t.model : ''}${team ? ` · team of up to ${team}` : ''}`)}`);
    if (fl.bg || runnerAlive()) return console.log(C.dim(`Queued. Follow it on the board or with: ${N} show ${t.id.slice(-6)}`));
    Tasks.set(t.id, { status: 'running' });
    return foreground(t.id);
  },

  async tasks(_pos, fl) {
    const p = fl.all ? null : await currentProject(false);
    const list = Tasks.list({ project_id: p?.id, limit: Number(fl.n) || 30 });
    if (!list.length) return console.log(C.dim('No tasks yet.'));
    for (const t of list) console.log(`${t.id.slice(-6)}  ${color(t.status).padEnd(18)} ${C.dim(t.stage.padEnd(8))} ${t.kind === 'sub' ? C.dim('  ↳ ') : t.kind === 'team' ? C.c('team ') : ''}${t.title.slice(0, 70)} ${C.dim(fmtAgo(t.updated_at))}${t.pr_url ? ' ' + C.c(t.pr_url) : ''}`);
  },

  async show(pos, fl) {
    const t = findTask(pos[0]);
    console.log(`${C.b(t.title)}\n${t.id} · ${color(t.status)} · stage ${t.stage} · ${t.provider}${t.branch ? ' · ' + t.branch : ''}${t.pr_url ? '\n' + C.c(t.pr_url) : ''}${t.error ? '\n' + C.r(t.error) : ''}\n`);
    for (const e of Events.since(t.id, 0, 5000)) printEvent(e);
    const kids = Tasks.children(t.id);
    if (kids.length) {
      console.log(`\n${C.b('Team')}`);
      for (const k of kids) console.log(`  ${k.id.slice(-6)}  ${color(k.status).padEnd(18)} ${C.dim(k.stage.padEnd(8))} ${k.title.slice(0, 64)}${k.branch ? C.dim(' · ' + k.branch) : ''}`);
    }
    const cps = Checkpoints.list(t.id);
    console.log(C.dim(`\n${cps.length} checkpoints · last ${cps.at(-1)?.stage || '-'} (${cps.at(-1)?.bytes || 0} bytes)`));
    if (fl.f || fl.follow) { Tasks.get(t.id).status === 'running' || resumeTask(t.id); }
  },

  async resume(pos) {
    const t = resumeTask(findTask(pos[0]).id);
    if (runnerAlive()) return console.log(`${C.g('✓')} queued, the board runner picks it up`);
    Tasks.set(t.id, { status: 'running' });
    return foreground(t.id);
  },
  async stop(pos) { const t = stopTask(findTask(pos[0]).id); console.log(`${C.g('✓')} ${t.id} stopped`); },

  async gates() {
    const g = Gates.pending();
    if (!g.length) return console.log(C.dim('Nothing waits for you.'));
    for (const x of g) console.log(`${C.y(x.id.slice(-6))} ${C.b(x.kind)} ${C.dim(x.title || '')}\n   ${x.detail.slice(0, 300).replace(/\n/g, '\n   ')}`);
    console.log(C.dim(`\n${N} approve <id>  ·  ${N} deny <id> --note "why"`));
  },
  async approve(pos, fl) { const g = findGate(pos[0]); if (!g) throw new Error('No such pending gate'); decideGate(g.id, true, fl.note); console.log(`${C.g('✓')} approved`); },
  async deny(pos, fl) { const g = findGate(pos[0]); if (!g) throw new Error('No such pending gate'); decideGate(g.id, false, fl.note); console.log(`${C.g('✓')} denied`); },

  async tickets(_pos, fl) {
    const p = await pickProject(fl);
    const tracker = fl.tracker || p.tracker || 'github';
    const list = await listTickets(tracker, { scope: fl.scope || p.tracker_scope, cwd: p.path });
    if (!list.length) return console.log(C.dim('No open tickets.'));
    for (const t of list) console.log(`${C.b(t.key.padEnd(10))} ${t.title.slice(0, 80)} ${C.dim(t.state || '')}`);
    console.log(C.dim(`\nStart one: ${N} run --ticket ${list[0].key}`));
  },

  async review(pos, fl) {
    const p = await pickProject(fl);
    if (!pos[0]) throw new Error(`Usage: ${N} review <pr-number>`);
    const { pr, review } = await reviewPR(p, pos[0], resolveProvider(fl.P));
    console.log(`${C.b(`#${pr.number} ${pr.title}`)}\n\n${review}`);
    if (fl.post) { await G.commentPR(p.path, pr.number, `### First-pass review\n\n${review}`); console.log(C.g('\n✓ posted on the PR')); }
  },

  async job([sub, ...rest], fl) {
    if (sub === 'add') {
      const p = await pickProject(fl);
      const [cron, ...prompt] = rest;
      if (!cron || !prompt.length) throw new Error(`Usage: ${N} job add "<cron>" "<prompt>"`);
      parseCron(cron);
      const j = Jobs.add({ project_id: p.id, name: fl.name || prompt.join(' ').slice(0, 40), cron, prompt: prompt.join(' '), provider: resolveProvider(fl.P) });
      return console.log(`${C.g('✓')} ${j.id} next run ${nextRun(cron)?.toLocaleString()} ${C.dim('(needs ' + N + ' board running)')}`);
    }
    if (sub === 'list' || !sub) {
      const js = Jobs.list();
      if (!js.length) return console.log(C.dim('No jobs.'));
      for (const j of js) console.log(`${j.id.slice(-6)} ${j.enabled ? C.g('on ') : C.dim('off')} ${C.b(j.cron.padEnd(14))} ${j.name} ${C.dim('next ' + (nextRun(j.cron)?.toLocaleString() || '-'))}`);
      return;
    }
    const j = Jobs.get(rest[0]) || Jobs.list().find((x) => x.id.endsWith(rest[0]));
    if (!j) throw new Error('No such job');
    if (sub === 'rm') { Jobs.remove(j.id); return console.log(`${C.g('✓')} removed`); }
    if (sub === 'run') { const t = await fireJob(j); return console.log(`${C.g('✓')} task ${t.id} queued`); }
    if (sub === 'off' || sub === 'on') { Jobs.set(j.id, { enabled: sub === 'on' ? 1 : 0 }); return console.log(`${C.g('✓')} ${sub}`); }
    throw new Error(`Usage: ${N} job add|list|run|rm|on|off`);
  },

  async goal([sub, ...rest], fl) {
    if (sub === 'add') {
      const p = await pickProject(fl);
      const title = rest.join(' ');
      if (!title) throw new Error(`Usage: ${N} goal add "<title>" --every 6h`);
      const o = Objectives.add({ project_id: p.id, title, body: fl.body || '', cadence_min: duration(fl.every || '6h') });
      return console.log(`${C.g('✓')} ${o.id} checked every ${fl.every || '6h'} ${C.dim('(worker runs while ' + N + ' board is on)')}`);
    }
    if (sub === 'list' || !sub) {
      for (const o of Objectives.list()) console.log(`${o.id.slice(-6)} ${hc(o.health)} ${C.b(o.title)} ${C.dim(`every ${o.cadence_min}m · last ${fmtAgo(o.last_check)}`)}\n   ${C.dim(o.last_note || '')}`);
      return;
    }
    const o = Objectives.get(rest[0]) || Objectives.list().find((x) => x.id.endsWith(rest[0]));
    if (!o) throw new Error('No such objective');
    if (sub === 'check') { const r = await checkObjective(o); return console.log(r ? `${hc(r.health)}\nobserve  ${r.observe}\ndecide   ${r.decide}\nact      ${r.act}` : C.r('check failed')); }
    if (sub === 'log') { for (const r of Objectives.receipts(o.id)) console.log(`${C.dim(new Date(r.ts).toLocaleString())} ${hc(r.health)}\n  ${r.decide}\n  ${C.dim(r.act)}`); return; }
    if (sub === 'pause' || sub === 'play') { Objectives.set(o.id, { status: sub === 'play' ? 'active' : 'paused' }); return console.log(`${C.g('✓')} ${sub}`); }
    throw new Error(`Usage: ${N} goal add|list|check|log|pause|play`);
  },

  async connect([tracker]) {
    if (tracker === 'linear') {
      console.log(C.dim('Linear > Settings > Security & access > Personal API keys > New key'));
      const apiKey = await askSecret('Linear API key');
      patchConfig((c) => { c.trackers.linear = { apiKey }; });
      closeAsk();
      const w = await trackerWhoami('linear');
      return console.log(`${C.g('✓')} Linear connected as ${w.name}`);
    }
    if (tracker === 'jira') {
      const site = await ask('Jira site (yourteam.atlassian.net)');
      const email = await ask('Atlassian email');
      console.log(C.dim('https://id.atlassian.com/manage-profile/security/api-tokens > Create API token'));
      const token = await askSecret('API token');
      patchConfig((c) => { c.trackers.jira = { site, email, token }; });
      closeAsk();
      const w = await trackerWhoami('jira');
      return console.log(`${C.g('✓')} Jira connected as ${w.name}`);
    }
    if (tracker === 'github') {
      if (!(await G.ghReady())) throw new Error('Log in first: gh auth login');
      const p = await currentProject(false);
      if (p) Projects.update(p.id, { tracker: 'github' });
      return console.log(`${C.g('✓')} GitHub issues use your gh login${p ? ` · ${p.name} now reads GitHub issues` : ''}`);
    }
    throw new Error(`Usage: ${N} connect linear|jira|github`);
  },

  async config([sub, key, ...val]) {
    if (sub === 'set') {
      const v = val.join(' ');
      if (!['defaultProvider', 'maxParallel', 'testRetries', 'telemetry'].includes(key)) throw new Error('Keys: defaultProvider, maxParallel, testRetries, telemetry');
      patchConfig((c) => { c[key] = key === 'defaultProvider' ? resolveProvider(v) || v : /^\d+$/.test(v) ? Number(v) : v === 'true' ? true : v === 'false' ? false : v; });
      return console.log(`${C.g('✓')} ${key} = ${v}`);
    }
    if (sub === 'rule') {
      patchConfig((c) => { c.gatePatterns = [...(c.gatePatterns || []), [key, ...val].join(' ')]; });
      return console.log(`${C.g('✓')} commands matching /${[key, ...val].join(' ')}/ now ask first`);
    }
    const c = loadConfig();
    console.log(JSON.stringify({ ...c, trackers: Object.fromEntries(Object.keys(c.trackers).map((k) => [k, 'connected'])) }, null, 2));
  },

  async project([sub, key, ...val], fl) {
    const p = await pickProject(fl);
    if (sub === 'set') {
      const allowed = ['provider', 'model', 'review_provider', 'tracker', 'tracker_scope', 'test_cmd', 'base_branch'];
      if (!allowed.includes(key)) throw new Error('Keys: ' + allowed.join(', '));
      let v = val.join(' ');
      if (key.includes('provider')) v = resolveProvider(v) || v;
      Projects.update(p.id, { [key]: v || null });
      return console.log(`${C.g('✓')} ${p.name}.${key} = ${v || '(none)'}`);
    }
    if (sub === 'rm') { Projects.remove(p.id); return console.log(`${C.g('✓')} ${p.name} removed (repo untouched)`); }
    console.log(JSON.stringify(Projects.get(p.id), null, 2));
  },

  async gate([state, kind], fl) {
    const p = await pickProject(fl);
    if (!['on', 'off'].includes(state) || !['plan', 'push'].includes(kind)) throw new Error(`Usage: ${N} gate on|off plan|push`);
    Projects.update(p.id, { gates: { ...p.gates, [kind]: state === 'on' } });
    console.log(`${C.g('✓')} ${kind} gate ${state}`);
  },

  async clean(_pos, fl) {
    const p = await pickProject(fl);
    let n = 0;
    for (const t of Tasks.list({ project_id: p.id, limit: 1000 })) {
      if (['done', 'stopped', 'failed'].includes(t.status) && t.worktree && fs.existsSync(t.worktree)) { await G.removeWorktree(p, t.worktree); n++; }
    }
    console.log(`${C.g('✓')} ${n} worktree(s) removed · branches kept`);
  },

  async stats() { console.log(Stats.summary()); },
  async remote([sub], fl) {
    const R = await import('./remote.js');
    if (sub === 'on') {
      const r = R.remoteOn({ url: fl.url, name: fl.name });
      await R.syncRemote({ force: true });
      console.log(`${C.g('✓')} remote approvals on
  open this link on your phone (keep it private, it is the key to this machine's gates):
  ${C.c(r.link)}
  approving needs a wallet holding $MIRMO. Gates still work here as usual.
  the relay sees gate text (commands, plans) while they wait. turn off with: ${N} remote off`);
    } else if (sub === 'off') {
      R.remoteOff();
      console.log(`${C.g('✓')} remote approvals off`);
    } else {
      const r = R.remoteInfo();
      console.log(r ? `remote approvals ${C.g('on')}\n  ${C.c(r.link)}` : `remote approvals ${C.dim('off')} · turn on with: ${N} remote on`);
    }
  },
  async version() { console.log(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version); }
};
COMMANDS.ls = COMMANDS.tasks;
COMMANDS.new = COMMANDS.run;
COMMANDS.team = (pos, fl) => COMMANDS.run(pos, { ...fl, team: fl.agents || fl.n || fl.team || true });

const hc = (h) => (h === 'on-track' ? C.g(h) : h === 'at-risk' ? C.y(h) : C.r(h || '-'));
function duration(s) {
  const m = String(s).match(/^(\d+)\s*(m|h|d)?$/i);
  if (!m) throw new Error('Use 30m, 6h or 1d');
  return Number(m[1]) * ({ m: 1, h: 60, d: 1440 }[(m[2] || 'm').toLowerCase()]);
}
function uniqueName(n) { let x = n, i = 2; while (Projects.get(x)) x = `${n}-${i++}`; return x; }
function guessTest(root) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    if (pkg.scripts?.test && !/no test specified/.test(pkg.scripts.test)) return 'npm test';
  } catch {}
  if (fs.existsSync(path.join(root, 'Cargo.toml'))) return 'cargo test';
  if (fs.existsSync(path.join(root, 'go.mod'))) return 'go test ./...';
  if (fs.existsSync(path.join(root, 'pyproject.toml')) || fs.existsSync(path.join(root, 'pytest.ini'))) return 'pytest -q';
  return null;
}
function runnerAlive() {
  try { const pid = Number(fs.readFileSync(P.pid, 'utf8')); process.kill(pid, 0); return pid !== process.pid; } catch { return false; }
}
function openUrl(url) {
  const [cmd, args] = IS_WIN ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  run(cmd, args).catch(() => {});
}
