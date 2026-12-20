// GitHub Issues through the user's own gh login. cwd = repo path.
import { gh } from '../git.js';

const shape = (i) => ({
  tracker: 'github', key: `#${i.number}`, title: i.title, body: i.body || '', url: i.url,
  state: i.state, assignee: i.assignees?.[0]?.login || null
});
const num = (key) => String(key).replace(/^#/, '');

export default {
  name: 'github',
  async whoami(_cfg, cwd) {
    const r = await gh(cwd, 'api', 'user', '--jq', '.login');
    if (r.code !== 0) throw new Error('gh is not logged in. Run: gh auth login');
    return { name: r.out.trim() };
  },
  async list(_cfg, { scope, cwd } = {}) {
    const args = ['issue', 'list', '--state', 'open', '--limit', '50', '--json', 'number,title,body,url,state,assignees'];
    if (scope === 'me') args.push('--assignee', '@me');
    const r = await gh(cwd, ...args);
    if (r.code !== 0) throw new Error('GitHub: ' + r.err.trim());
    return JSON.parse(r.out).map(shape);
  },
  async get(_cfg, key, cwd) {
    const r = await gh(cwd, 'issue', 'view', num(key), '--json', 'number,title,body,url,state,assignees,comments');
    if (r.code !== 0) throw new Error('GitHub: ' + r.err.trim());
    const i = JSON.parse(r.out);
    const t = shape(i);
    t.comments = (i.comments || []).slice(-20).map((c) => `${c.author?.login || 'someone'}: ${c.body}`);
    return t;
  },
  async comment(_cfg, key, body, cwd) {
    const r = await gh(cwd, 'issue', 'comment', num(key), '--body', body);
    if (r.code !== 0) throw new Error('GitHub: ' + r.err.trim());
  },
  async moveTo() { return false; }
};
