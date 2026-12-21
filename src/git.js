import fs from 'node:fs';
import path from 'node:path';
import { run, P, which } from './util.js';

export const git = (cwd, ...args) => run('git', args, { cwd });

export async function isRepo(dir) {
  return (await git(dir, 'rev-parse', '--is-inside-work-tree')).out.trim() === 'true';
}
export async function repoRoot(dir) {
  const r = await git(dir, 'rev-parse', '--show-toplevel');
  return r.code === 0 ? path.resolve(r.out.trim()) : null;
}
export async function defaultBranch(dir) {
  const r = await git(dir, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD');
  if (r.code === 0 && r.out.trim()) return r.out.trim().replace(/^origin\//, '');
  for (const b of ['main', 'master', 'trunk']) if ((await git(dir, 'rev-parse', '--verify', '--quiet', b)).code === 0) return b;
  return (await git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')).out.trim() || 'main';
}
export async function hasRemote(dir) {
  return (await git(dir, 'remote')).out.split(/\s+/).includes('origin');
}

// Every task works in its own worktree + branch. Main is never touched by an agent.
export async function createWorktree(project, task, branch) {
  const dir = path.join(P.worktrees, project.name.replace(/[^\w.-]/g, '_'), task.id);
  if (fs.existsSync(path.join(dir, '.git'))) return dir;
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  let base = project.base_branch;
  if (await hasRemote(project.path)) {
    await git(project.path, 'fetch', 'origin', base);
    if ((await git(project.path, 'rev-parse', '--verify', '--quiet', `origin/${base}`)).code === 0) base = `origin/${base}`;
  }
  let r = await git(project.path, 'worktree', 'add', '-b', branch, dir, base);
  if (r.code !== 0 && /already exists/.test(r.err)) r = await git(project.path, 'worktree', 'add', dir, branch);
  if (r.code !== 0) throw new Error(`git worktree failed: ${r.err.trim()}`);
  return dir;
}
export async function removeWorktree(project, dir) {
  if (dir && fs.existsSync(dir)) await git(project.path, 'worktree', 'remove', '--force', dir);
  await git(project.path, 'worktree', 'prune');
}

export async function changedFiles(cwd) {
  return (await git(cwd, 'status', '--porcelain')).out.split('\n').filter(Boolean);
}
export async function commitAll(cwd, message) {
  await git(cwd, 'add', '-A');
  let r = await git(cwd, 'commit', '-m', message);
  // Machine with no git identity yet: sign as the tool instead of failing the task.
  if (r.code !== 0 && /tell me who you are|user\.(name|email)|identity/i.test(r.err + r.out))
    r = await git(cwd, '-c', 'user.name=MIRMO', '-c', 'user.email=mirmo@localhost', 'commit', '-m', message);
  if (r.code !== 0) throw new Error(r.out.trim() || r.err.trim());
  return (await git(cwd, 'rev-parse', 'HEAD')).out.trim();
}
// Merge a part's branch into the team branch. Returns the files left in conflict (empty = merged).
export async function mergeBranch(cwd, branch, message) {
  let r = await git(cwd, 'merge', '--no-ff', '-m', message, branch);
  if (r.code !== 0 && /tell me who you are|user\.(name|email)|identity/i.test(r.err + r.out))
    r = await git(cwd, '-c', 'user.name=MIRMO', '-c', 'user.email=mirmo@localhost', 'merge', '--no-ff', '-m', message, branch);
  if (r.code === 0) return [];
  const files = (await git(cwd, 'diff', '--name-only', '--diff-filter=U')).out.split('\n').filter(Boolean);
  if (!files.length) throw new Error(`merge of ${branch} failed: ${(r.err || r.out).trim()}`);
  return files;
}
export async function conflictMarkers(cwd, files) {
  if (!files.length) return [];
  const r = await git(cwd, 'grep', '-l', '-E', '^(<<<<<<<|>>>>>>>)( |$)', '--', ...files);
  return r.out.split('\n').filter(Boolean);
}
export async function abortMerge(cwd) { await git(cwd, 'merge', '--abort'); }
export async function isMerged(cwd, branch) {
  return (await git(cwd, 'merge-base', '--is-ancestor', branch, 'HEAD')).code === 0;
}

export async function aheadCount(cwd, base) {
  const ref = (await git(cwd, 'rev-parse', '--verify', '--quiet', `origin/${base}`)).code === 0 ? `origin/${base}` : base;
  return Number((await git(cwd, 'rev-list', '--count', `${ref}..HEAD`)).out.trim() || 0);
}
export async function diffAgainst(cwd, base) {
  const ref = (await git(cwd, 'rev-parse', '--verify', '--quiet', `origin/${base}`)).code === 0 ? `origin/${base}` : base;
  const stat = (await git(cwd, 'diff', '--stat', `${ref}...HEAD`)).out;
  const diff = (await git(cwd, 'diff', `${ref}...HEAD`)).out;
  return { stat, diff };
}
export async function push(cwd, branch) {
  const r = await git(cwd, 'push', '-u', 'origin', branch);
  if (r.code !== 0) throw new Error(r.err.trim());
}

// ---------- GitHub through the gh CLI (uses the user's own gh login)
export const gh = (cwd, ...args) => run('gh', args, { cwd });
export const ghReady = async () => !!which('gh') && (await run('gh', ['auth', 'status'])).code === 0;

export async function openPR(cwd, { base, branch, title, body, draft = true }) {
  const bodyFile = path.join(P.tmp, `pr-${Date.now()}.md`);
  fs.writeFileSync(bodyFile, body);
  const args = ['pr', 'create', '--base', base, '--head', branch, '--title', title, '--body-file', bodyFile];
  if (draft) args.push('--draft');
  const r = await gh(cwd, ...args);
  fs.rmSync(bodyFile, { force: true });
  if (r.code !== 0) {
    if (/already exists/.test(r.err)) {
      const v = await gh(cwd, 'pr', 'view', branch, '--json', 'url,number');
      return JSON.parse(v.out);
    }
    throw new Error(r.err.trim());
  }
  const url = r.out.trim().split('\n').pop();
  return { url, number: Number(url.split('/').pop()) };
}
export async function commentPR(cwd, ref, body) {
  const f = path.join(P.tmp, `prc-${Date.now()}.md`);
  fs.writeFileSync(f, body);
  const r = await gh(cwd, 'pr', 'comment', String(ref), '--body-file', f);
  fs.rmSync(f, { force: true });
  if (r.code !== 0) throw new Error(r.err.trim());
}
export async function prDiff(cwd, ref) {
  const meta = await gh(cwd, 'pr', 'view', String(ref), '--json', 'number,title,body,url,headRefName,baseRefName');
  if (meta.code !== 0) throw new Error(meta.err.trim());
  const diff = await gh(cwd, 'pr', 'diff', String(ref));
  return { ...JSON.parse(meta.out), diff: diff.out };
}
