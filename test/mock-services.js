// Local mocks of the Linear GraphQL API, Jira Cloud REST v3 and Ollama /api/chat, for tests only.
import http from 'node:http';
const calls = [];
const json = (res, d, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
const body = async (req) => { let s = ''; for await (const c of req) s += c; return s ? JSON.parse(s) : {}; };
const issue = { id: 'uuid-42', identifier: 'ENG-42', title: 'Add hello file', description: 'Create hello.txt', url: 'https://linear.app/acme/issue/ENG-42', priority: 2, state: { name: 'Todo', type: 'unstarted' }, team: { key: 'ENG' }, assignee: { name: 'Kai' } };
let ollamaStep = 0;
http.createServer(async (req, res) => {
  const b = await body(req);
  calls.push(`${req.method} ${req.url} ${JSON.stringify(b).slice(0, 300)}`);
  if (req.url === '/__calls') return json(res, calls);
  if (req.url === '/linear') {
    if (req.headers.authorization !== 'lin_test') return json(res, { errors: [{ message: 'auth' }] }, 401);
    const q = b.query;
    if (q.includes('viewer')) return json(res, { data: { viewer: { name: 'Kai', email: 'k@x' } } });
    if (q.includes('commentCreate')) return json(res, { data: { commentCreate: { success: b.variables.i.issueId === 'uuid-42' } } });
    if (q.includes('issueUpdate')) return json(res, { data: { issueUpdate: { success: true } } });
    if (q.includes('teams(')) return json(res, { data: { teams: { nodes: [{ states: { nodes: [{ id: 's1', name: 'In Review' }] } }] } } });
    if (q.includes('issue(id')) return json(res, { data: { issue: b.variables.id === 'ENG-42' ? { ...issue, comments: { nodes: [{ body: 'ship it', user: { name: 'Lea' } }] } } : null } });
    if (q.includes('issues(')) return json(res, { data: { issues: { nodes: [issue] } } });
  }
  if (req.url.startsWith('/rest/api/3/')) {
    if (!String(req.headers.authorization).startsWith('Basic ')) return json(res, {}, 401);
    const u = req.url.replace('/rest/api/3/', '');
    const ji = { key: 'PROJ-7', fields: { summary: 'Add hello file', description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Create hello.txt please' }] }] }, status: { name: 'To Do' }, assignee: null, comment: { comments: [] } } };
    if (u === 'myself') return json(res, { displayName: 'Kai', emailAddress: 'k@x' });
    if (u.startsWith('search/jql')) return json(res, { issues: [ji] });
    if (u.startsWith('issue/PROJ-7/comment')) return json(res, { id: '1' }, 201);
    if (u.startsWith('issue/PROJ-7/transitions')) return req.method === 'GET' ? json(res, { transitions: [{ id: '31', name: 'Review', to: { name: 'In Review' } }] }) : (res.writeHead(204), res.end());
    if (u.startsWith('issue/PROJ-7')) return json(res, ji);
  }
  if (req.url === '/api/tags') return json(res, { models: [] });
  if (req.url === '/api/chat') {
    const seq = [
      { tool_calls: [{ function: { name: 'list_dir', arguments: { path: '.' } } }] },
      { tool_calls: [{ function: { name: 'run_command', arguments: { command: 'rm -rf node_modules' } } }] },
      { tool_calls: [{ function: { name: 'write_file', arguments: { path: 'hello.txt', content: 'hello\n' } } }, { function: { name: 'write_file', arguments: { path: 'ok.flag', content: '1' } } }] },
      { tool_calls: [{ function: { name: 'finish', arguments: { summary: 'Wrote hello.txt' } } }] }
    ];
    if (b.tools.some((t) => t.function.name === 'write_file')) return json(res, { message: { role: 'assistant', content: '', ...seq[Math.min(ollamaStep++, 3)] } });
    return json(res, { message: { role: 'assistant', content: /strict code reviewer/.test(b.messages[1].content) ? 'No blocking issues.' : 'Plan: write hello.txt' } });
  }
  json(res, { error: 'mock: unhandled ' + req.url }, 404);
}).listen(Number(process.argv[2] || 8811), '127.0.0.1');
