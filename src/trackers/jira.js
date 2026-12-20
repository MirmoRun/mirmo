import { BRAND } from '../brand.js';
// Jira Cloud REST v3 with email + API token (id.atlassian.com > Security > API tokens).
function base(cfg) {
  if (!cfg?.site || !cfg?.email || !cfg?.token) throw new Error('Jira is not connected. Run: ' + BRAND.cli + ' connect jira');
  const site = cfg.site.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return { site, auth: 'Basic ' + Buffer.from(`${cfg.email}:${cfg.token}`).toString('base64') };
}
async function api(cfg, method, p, body) {
  const { site, auth } = base(cfg);
  const r = await fetch(`${process.env.MIRMO_JIRA_BASE || 'https://' + site}${p}`, {
    method,
    headers: { authorization: auth, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!r.ok) throw new Error(`Jira ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.status === 204 ? {} : r.json();
}

// Atlassian Document Format to plain text.
export function adfText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.type === 'text') return node.text || '';
  if (node.type === 'hardBreak') return '\n';
  const inner = (node.content || []).map(adfText).join('');
  if (['paragraph', 'heading', 'listItem', 'codeBlock', 'blockquote'].includes(node.type)) return inner + '\n';
  return inner;
}
const adfDoc = (text) => ({
  type: 'doc', version: 1,
  content: String(text).split(/\n{2,}/).map((p) => ({ type: 'paragraph', content: [{ type: 'text', text: p }] }))
});

const shape = (cfg, i) => ({
  tracker: 'jira', key: i.key, title: i.fields?.summary || '', body: adfText(i.fields?.description).trim(),
  url: `https://${base(cfg).site}/browse/${i.key}`, state: i.fields?.status?.name, assignee: i.fields?.assignee?.displayName || null
});

export default {
  name: 'jira',
  async whoami(cfg) { const m = await api(cfg, 'GET', '/rest/api/3/myself'); return { name: m.displayName, email: m.emailAddress }; },
  async list(cfg, { scope } = {}) {
    // scope: project key (PROJ) or "me"
    let jql = 'statusCategory != Done';
    if (scope && scope !== 'me') jql = `project = "${scope.replace(/"/g, '')}" AND ` + jql;
    if (scope === 'me') jql = 'assignee = currentUser() AND ' + jql;
    jql += ' ORDER BY updated DESC';
    const q = new URLSearchParams({ jql, maxResults: '50', fields: 'summary,description,status,assignee' });
    const d = await api(cfg, 'GET', `/rest/api/3/search/jql?${q}`);
    return (d.issues || []).map((i) => shape(cfg, i));
  },
  async get(cfg, key) {
    const i = await api(cfg, 'GET', `/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,description,status,assignee,comment`);
    const t = shape(cfg, i);
    t.comments = (i.fields?.comment?.comments || []).slice(-20).map((c) => `${c.author?.displayName || 'someone'}: ${adfText(c.body).trim()}`);
    return t;
  },
  async comment(cfg, key, body) {
    await api(cfg, 'POST', `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, { body: adfDoc(body) });
  },
  async moveTo(cfg, key, stateName) {
    const d = await api(cfg, 'GET', `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`);
    const tr = (d.transitions || []).find((t) => t.name.toLowerCase() === stateName.toLowerCase() || t.to?.name?.toLowerCase() === stateName.toLowerCase());
    if (!tr) return false;
    await api(cfg, 'POST', `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, { transition: { id: tr.id } });
    return true;
  }
};
