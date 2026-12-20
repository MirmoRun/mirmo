import { BRAND } from '../brand.js';
// Linear GraphQL API with a personal API key (Settings > Security & access > Personal API keys).
const URL = process.env.MIRMO_LINEAR_URL || 'https://api.linear.app/graphql';

async function gql(cfg, query, variables = {}) {
  if (!cfg?.apiKey) throw new Error('Linear is not connected. Run: ' + BRAND.cli + ' connect linear');
  const r = await fetch(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: cfg.apiKey },
    body: JSON.stringify({ query, variables })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.errors) throw new Error('Linear: ' + (j.errors?.[0]?.message || r.status));
  return j.data;
}

const FIELDS = `id identifier title description url priority state { name type } team { key } assignee { name }`;
const shape = (n) => ({
  tracker: 'linear', key: n.identifier, title: n.title, body: n.description || '', url: n.url,
  state: n.state?.name, team: n.team?.key, assignee: n.assignee?.name || null, _id: n.id
});

export default {
  name: 'linear',
  async whoami(cfg) { return (await gql(cfg, `{ viewer { name email } }`)).viewer; },
  async list(cfg, { scope } = {}) {
    // scope: team key (ENG) or "me"
    const filter = { state: { type: { nin: ['completed', 'canceled'] } } };
    if (scope && scope !== 'me') filter.team = { key: { eq: scope } };
    if (scope === 'me') filter.assignee = { isMe: { eq: true } };
    const d = await gql(cfg, `query($f: IssueFilter) { issues(filter: $f, first: 50, orderBy: updatedAt) { nodes { ${FIELDS} } } }`, { f: filter });
    return d.issues.nodes.map(shape);
  },
  async get(cfg, key) {
    const d = await gql(cfg, `query($id: String!) { issue(id: $id) { ${FIELDS} comments(first: 20) { nodes { body user { name } } } } }`, { id: key });
    if (!d.issue) throw new Error(`Linear issue ${key} not found`);
    const t = shape(d.issue);
    t.comments = (d.issue.comments?.nodes || []).map((c) => `${c.user?.name || 'someone'}: ${c.body}`);
    return t;
  },
  async comment(cfg, key, body) {
    const t = await this.get(cfg, key);
    await gql(cfg, `mutation($i: CommentCreateInput!) { commentCreate(input: $i) { success } }`, { i: { issueId: t._id, body } });
  },
  async moveTo(cfg, key, stateName) {
    const t = await this.get(cfg, key);
    const d = await gql(cfg, `query($k: String!) { teams(filter: { key: { eq: $k } }) { nodes { states { nodes { id name } } } } }`, { k: t.team });
    const st = d.teams.nodes[0]?.states.nodes.find((s) => s.name.toLowerCase() === stateName.toLowerCase());
    if (!st) return false;
    await gql(cfg, `mutation($id: String!, $s: String!) { issueUpdate(id: $id, input: { stateId: $s }) { success } }`, { id: t._id, s: st.id });
    return true;
  }
};
