import { Projects, Tasks, Events, Checkpoints, Gates } from './db.js';
import { runAgent, live, resolveProvider } from './providers.js';
import { loadConfig } from './config.js';
import * as G from './git.js';
import { parseRef, fetchTicket, commentTicket, moveTicket } from './trackers/index.js';
import { BRAND } from './brand.js';
import { sh, tail, slug } from './util.js';

export const STAGES = ['prepare', 'plan', 'code', 'test', 'commit', 'push', 'pr', 'review', 'report', 'done'];
const STAGE_GATES = ['plan', 'push']; // gates that pause between stages (configurable per project)

const log = (t, kind, text) => Events.add(t.id, kind, text);

// ---------- create
export async function createTask({ project, goal, ticket, provider, model, objective_id, job_id }) {
  let ref = null, title = goal, ticket_url = null;
  if (ticket) {
    ref = parseRef(ticket, project.tracker);
    if (!ref) throw new Error(`Cannot read ticket reference "${ticket}"`);
    const tk = await fetchTicket(ref, project.path);
    title = `${tk.key} ${tk.title}`;
    ticket_url = tk.url;
    if (!goal) goal = tk.title;
  }
  if (!goal) throw new Error('A task needs a goal or a ticket');
  return Tasks.add({
    project_id: project.id, title: String(title).slice(0, 200), goal,
    ticket_ref: ref ? `${ref.tracker}:${ref.key}` : null, ticket_url,
    provider: resolveProvider(provider) || project.provider || loadConfig().defaultProvider,
    model: model || project.model || loadConfig().models[project.provider] || null,
    objective_id, job_id
  });
}

// ---------- run (wake → work → sleep)
export async function runTask(taskId) {
  let task = Tasks.get(taskId);
  const project = Projects.get(task.project_id);
  if (!project) return Tasks.set(taskId, { status: 'failed', error: 'project removed' });
  const cp = Checkpoints.last(taskId);
  const state = cp?.state || { approved: {}, attempts: 0 };
  state.approved ||= {};
  const t0 = Date.now();
  log(task, 'stage', cp ? `Wake: checkpoint loaded at stage "${task.stage}" (${Date.now() - t0} ms)` : 'Wake: fresh start');
  Tasks.set(taskId, { status: 'running', pid: process.pid });

  while (true) {
    task = Tasks.get(taskId);
    if (task.status !== 'running') { log(task, 'info', `Sleep: task is ${task.status}`); return task; }
    const stage = task.stage;
    if (stage === 'done') return Tasks.set(taskId, { status: 'done', pid: null });
    let res;
    try {
      res = await STEP[stage](task, project, state);
    } catch (e) {
      log(task, 'error', `${stage}: ${e.message}`);
      Checkpoints.save(taskId, stage, state);
      return Tasks.set(taskId, { status: 'failed', error: `${stage}: ${e.message}`, pid: null });
    }
    if (Tasks.get(taskId).status !== 'running') { Checkpoints.save(taskId, stage, state); return Tasks.get(taskId); }
    if (res?.wait) {
      Checkpoints.save(taskId, stage, state);
      log(task, 'stage', `Sleep: waiting on ${res.wait} approval. Checkpoint saved.`);
      return Tasks.set(taskId, { status: 'waiting', pid: null });
    }
    const next = res?.next || STAGES[STAGES.indexOf(stage) + 1];
    Tasks.set(taskId, { stage: next });
    Checkpoints.save(taskId, next, state);
    log(task, 'stage', `→ ${next}`);
  }
}

function gateOn(project, kind) {
  return !!(project.gates || {})[kind];
}

// A stage-level gate: open once, then the task sleeps until the human decides.
function stageGate(task, project, state, kind, detail) {
  if (!gateOn(project, kind) || state.approved[kind]) return null;
  if (!Gates.forTask(task.id).some((g) => g.kind === kind && g.status === 'pending')) Gates.open(task.id, kind, detail);
  return { wait: kind };
}

// Called by CLI / board after a human decides.
export function decideGate(gateId, approved, note) {
  const g = Gates.decide(gateId, approved, note);
  if (!g) return null;
  const task = Tasks.get(g.task_id);
  if (!task || !STAGE_GATES.includes(g.kind)) return g; // command gates are picked up live by the waiting hook
  const cp = Checkpoints.last(task.id);
  const state = cp?.state || { approved: {} };
  state.approved ||= {};
  if (approved) {
    state.approved[g.kind] = true;
    Checkpoints.save(task.id, task.stage, state);
    Tasks.set(task.id, { status: 'queued' });
  } else if (g.kind === 'plan' && note) {
    state.feedback = note; state.plan = null;
    Checkpoints.save(task.id, 'plan', state);
    Tasks.set(task.id, { status: 'queued', stage: 'plan' });
  } else {
    Tasks.set(task.id, { status: 'stopped', error: `${g.kind} denied` });
  }
  return g;
}

export function stopTask(taskId) {
  const t = Tasks.get(taskId);
  if (!t) return null;
  Tasks.set(taskId, { status: 'stopped', pid: null });
  const child = live.get(taskId);
  if (child) { try { child.kill(); } catch {} }
  for (const g of Gates.pending(taskId)) Gates.decide(g.id, false, 'task stopped');
  Events.add(taskId, 'info', 'Stopped by human');
  return Tasks.get(taskId);
}

export function resumeTask(taskId) {
  const t = Tasks.get(taskId);
  if (!t) return null;
  if (['failed', 'stopped', 'waiting'].includes(t.status)) Tasks.set(taskId, { status: 'queued', error: null });
  return Tasks.get(taskId);
}

// ---------- stages
async function agent(task, project, state, prompt, mode, { quiet = false } = {}) {
  const r = await runAgent({
    provider: task.provider, model: task.model, prompt, cwd: state.worktree || project.path, mode,
    sessionId: state.sessionProvider === task.provider ? state.sessionId : null,
    taskId: task.id,
    onEvent: (kind, text) => { if (!(quiet && kind === 'agent')) Events.add(task.id, kind, text); }
  });
  if (r.sessionId) { state.sessionId = r.sessionId; state.sessionProvider = task.provider; Tasks.set(task.id, { session_id: r.sessionId }); }
  if (r.costUsd) Tasks.set(task.id, { cost_usd: (Tasks.get(task.id).cost_usd || 0) + r.costUsd });
  if (!r.ok) throw new Error(r.text || 'agent failed');
  return r.text;
}

function context(task, state) {
  let s = `Goal: ${task.goal}\n`;
  if (state.ticket) {
    s += `\nTicket ${state.ticket.key} (${state.ticket.url})\nTitle: ${state.ticket.title}\n\n${state.ticket.body || '(no description)'}\n`;
    if (state.ticket.comments?.length) s += `\nComments:\n${state.ticket.comments.join('\n')}\n`;
  }
  return s;
}

const STEP = {
  async prepare(task, project, state) {
    if (task.ticket_ref && !state.ticket) {
      const [tracker, key] = task.ticket_ref.split(/:(.+)/);
      state.ticket = await fetchTicket({ tracker, key }, project.path);
      log(task, 'info', `Ticket loaded: ${state.ticket.key} ${state.ticket.title}`);
    }
    const key = state.ticket ? slug(state.ticket.key, 20) + '-' : '';
    state.branch ||= `${BRAND.branchPrefix}/${key}${slug(state.ticket?.title || task.goal, 36)}-${task.id.slice(-4)}`;
    state.worktree = await G.createWorktree(project, task, state.branch);
    Tasks.set(task.id, { branch: state.branch, worktree: state.worktree });
    log(task, 'info', `Worktree ready on branch ${state.branch}`);
  },

  async plan(task, project, state) {
    if (!state.plan) {
      const prompt = `${context(task, state)}
You are in the repository at the current directory. Read the code you need, then write a short implementation plan:
the files you will change, the steps, and how you will check it works.
Do not edit any file yet.${state.feedback ? `\n\nThe reviewer rejected the previous plan with this note: ${state.feedback}` : ''}`;
      state.plan = await agent(task, project, state, prompt, 'read', { quiet: true });
      log(task, 'plan', state.plan);
    }
    return stageGate(task, project, state, 'plan', state.plan);
  },

  async code(task, project, state) {
    const prompt = state.testFailure
      ? `The project tests failed after your change. Fix the code so they pass. Do not weaken or delete tests.\n\n${tail(state.testFailure, 8000)}`
      : `${context(task, state)}
Plan:
${state.plan || '(no plan)'}

Implement it now in this repository.
Rules: stay inside this folder, keep the change focused, follow the existing style, add or update tests when it makes sense.
Do not commit, push or open a pull request: that is handled for you.
When you are done, reply with a short summary of what changed.`;
    const out = await agent(task, project, state, prompt, 'code');
    state.summary = state.testFailure && state.summary ? `${state.summary}\n\nTest fix: ${out}` : out;
    state.testFailure = null;
  },

  async test(task, project, state) {
    if (!project.test_cmd) { log(task, 'info', 'No test command set for this project. Skipping tests.'); state.tests = 'not configured'; return; }
    log(task, 'tool', `$ ${project.test_cmd}`);
    const r = await sh(project.test_cmd, { cwd: state.worktree });
    log(task, r.code === 0 ? 'info' : 'error', tail(r.out, 4000) || `exit ${r.code}`);
    if (r.code === 0) { state.tests = 'passed'; return; }
    state.attempts = (state.attempts || 0) + 1;
    Tasks.set(task.id, { attempts: state.attempts });
    if (state.attempts > loadConfig().testRetries) throw new Error(`tests still failing after ${state.attempts} fix attempts`);
    state.testFailure = `$ ${project.test_cmd}\nexit ${r.code}\n${r.out}`;
    log(task, 'info', `Tests failed. Fix attempt ${state.attempts}.`);
    return { next: 'code' };
  },

  async commit(task, project, state) {
    const files = await G.changedFiles(state.worktree);
    if (!files.length) {
      if ((await G.aheadCount(state.worktree, project.base_branch)) > 0) return; // already committed (resume)
      throw new Error('the agent made no changes');
    }
    const msg = `${state.ticket ? state.ticket.key + ': ' : ''}${(state.ticket?.title || task.goal).split('\n')[0].slice(0, 72)}\n\n${state.summary || ''}`.trim();
    state.sha = await G.commitAll(state.worktree, msg);
    log(task, 'info', `Committed ${files.length} file(s) on ${state.branch} (${state.sha.slice(0, 8)})`);
  },

  async push(task, project, state) {
    if (!(await G.hasRemote(project.path))) {
      state.local = true;
      log(task, 'info', `No "origin" remote. The work stays on local branch ${state.branch}.`);
      return { next: 'review' };
    }
    const g = stageGate(task, project, state, 'push', `Push ${state.branch} to origin`);
    if (g) return g;
    await G.push(state.worktree, state.branch);
    log(task, 'info', `Pushed ${state.branch}`);
  },

  async pr(task, project, state) {
    if (state.prUrl) return;
    if (!(await G.ghReady())) { log(task, 'error', 'GitHub CLI not logged in (gh auth login). Branch pushed, no PR opened.'); return { next: 'review' }; }
    const title = `${state.ticket ? state.ticket.key + ': ' : ''}${(state.ticket?.title || task.goal).split('\n')[0].slice(0, 90)}`;
    const body = [
      state.ticket ? `Closes ${state.ticket.tracker === 'github' ? state.ticket.key : `[${state.ticket.key}](${state.ticket.url})`}` : null,
      '## Summary', state.summary || '_No summary_',
      '## Plan', state.plan || '_No plan_',
      '## Checks', `Tests: ${state.tests || 'not run'}`,
      '---', `Opened by ${BRAND.name} · agent: ${task.provider}${task.model ? ' / ' + task.model : ''} · human review required before merge`
    ].filter(Boolean).join('\n\n');
    const pr = await G.openPR(state.worktree, { base: project.base_branch, branch: state.branch, title, body, draft: true });
    state.prUrl = pr.url; state.prNumber = pr.number;
    Tasks.set(task.id, { pr_url: pr.url });
    log(task, 'info', `Draft PR opened: ${pr.url}`);
  },

  async review(task, project, state) {
    if (state.reviewed) return;
    const { stat, diff } = await G.diffAgainst(state.worktree, project.base_branch);
    if (!diff.trim()) return;
    const reviewer = project.review_provider || task.provider;
    const prompt = `You are a strict code reviewer. Review this change for bugs, regressions, security issues and missing tests.
Report only real problems, most severe first, one per line as: path:line - problem - fix.
If nothing is wrong, say "No blocking issues." Do not edit files.

${context(task, state)}
Diff stat:
${stat}
Diff:
${tail(diff, 120000)}`;
    const r = await runAgent({
      provider: reviewer, model: reviewer === task.provider ? task.model : null, prompt, cwd: state.worktree, mode: 'read',
      taskId: task.id, onEvent: (k, x) => { if (k !== 'agent') Events.add(task.id, k, x); }
    });
    if (!r.ok) throw new Error('review: ' + r.text);
    state.review = r.text; state.reviewed = true;
    log(task, 'review', r.text);
    if (state.prNumber) {
      await G.commentPR(state.worktree, state.prNumber, `### First-pass review (${reviewer})\n\n${r.text}\n\n_Automated review. A human still decides._`);
      log(task, 'info', 'Review posted on the PR');
    }
  },

  async report(task, project, state) {
    if (!state.ticket || state.reported) return;
    const where = state.prUrl ? `Draft PR: ${state.prUrl}` : `Local branch: ${state.branch}`;
    try {
      await commentTicket({ tracker: state.ticket.tracker, key: state.ticket.key }, `${BRAND.name} finished a first pass.\n\n${where}\n\n${state.summary || ''}`, project.path);
      if (state.prUrl) await moveTicket({ tracker: state.ticket.tracker, key: state.ticket.key }, 'In Review', project.path).catch(() => {});
      log(task, 'info', `Ticket ${state.ticket.key} updated`);
    } catch (e) { log(task, 'error', `Could not update ticket: ${e.message}`); }
    state.reported = true;
  },

  async done() { return { next: 'done' }; }
};

// ---------- standalone PR review: <cli> review 123
export async function reviewPR(project, ref, provider) {
  const pr = await G.prDiff(project.path, ref);
  const prompt = `You are a strict code reviewer. Review this pull request for bugs, regressions, security issues and missing tests.
Report only real problems, most severe first, one per line as: path:line - problem - fix. If nothing is wrong, say "No blocking issues."

PR #${pr.number}: ${pr.title}
${pr.body || ''}

${tail(pr.diff, 150000)}`;
  const r = await runAgent({ provider: provider || project.review_provider || project.provider, prompt, cwd: project.path, mode: 'read' });
  if (!r.ok) throw new Error(r.text);
  return { pr, review: r.text };
}
