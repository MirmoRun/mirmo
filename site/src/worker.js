// MIRMO site backend: static site + live stats + feedback board + CA, all on one Worker with its own KV.
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

async function cached(env, key, ttl, fn) {
  const hit = await env.MIRMO_DB.get(key, 'json');
  if (hit && Date.now() - hit.at < ttl * 1000) return hit.data;
  try {
    const data = await fn();
    await env.MIRMO_DB.put(key, JSON.stringify({ at: Date.now(), data }));
    return data;
  } catch (e) {
    if (hit) return hit.data;
    throw e;
  }
}

async function gh(env, path) {
  const r = await fetch(`https://api.github.com${path}`, {
    headers: { 'user-agent': 'mirmo-site', accept: 'application/vnd.github+json', ...(env.GH_TOKEN ? { authorization: `Bearer ${env.GH_TOKEN}` } : {}) }
  });
  if (!r.ok) throw new Error(`github ${r.status}`);
  return r.json();
}

async function stats(env) {
  return cached(env, 'stats', 600, async () => {
    const repo = env.GH_REPO;
    const since = new Date(Date.now() - 7 * 86400e3).toISOString();
    const [info, commits, prs, npm] = await Promise.all([
      gh(env, `/repos/${repo}`),
      gh(env, `/repos/${repo}/commits?since=${since}&per_page=100`),
      gh(env, `/search/issues?q=${encodeURIComponent(`repo:${repo} is:pr is:merged merged:>=${since.slice(0, 10)}`)}&per_page=1`),
      fetch(`https://api.npmjs.org/downloads/point/last-week/${env.NPM_PACKAGE}`).then((r) => (r.ok ? r.json() : { downloads: 0 })).catch(() => ({ downloads: 0 }))
    ]);
    return {
      stars: info.stargazers_count, forks: info.forks_count,
      commits7d: commits.length, prs7d: prs.total_count, downloads7d: npm.downloads || 0,
      lastCommit: commits[0] ? { sha: commits[0].sha.slice(0, 7), msg: commits[0].commit.message.split('\n')[0], at: commits[0].commit.author.date } : null,
      recent: commits.slice(0, 8).map((c) => ({ sha: c.sha.slice(0, 7), msg: c.commit.message.split('\n')[0].slice(0, 90), at: c.commit.author.date, url: c.html_url }))
    };
  });
}

async function feedback(req, env) {
  if (req.method === 'GET') return json((await env.MIRMO_DB.get('feedback', 'json')) || []);
  const ip = req.headers.get('cf-connecting-ip') || 'x';
  const lock = `rl:${ip}`;
  if (await env.MIRMO_DB.get(lock)) return json({ error: 'One post per minute.' }, 429);
  const b = await req.json().catch(() => ({}));
  const text = String(b.text || '').trim().slice(0, 600);
  const handle = String(b.handle || '').trim().replace(/[^\w@.-]/g, '').slice(0, 30);
  if (text.length < 8) return json({ error: 'Write a bit more.' }, 400);
  await env.MIRMO_DB.put(lock, '1', { expirationTtl: 60 });
  const list = (await env.MIRMO_DB.get('feedback', 'json')) || [];
  const item = { id: crypto.randomUUID().slice(0, 8), text, handle, at: Date.now(), votes: 0 };
  list.unshift(item);
  await env.MIRMO_DB.put('feedback', JSON.stringify(list.slice(0, 300)));
  return json(item);
}

async function vote(req, env, id) {
  const ip = req.headers.get('cf-connecting-ip') || 'x';
  const k = `v:${id}:${ip}`;
  if (await env.MIRMO_DB.get(k)) return json({ error: 'Already voted.' }, 429);
  const list = (await env.MIRMO_DB.get('feedback', 'json')) || [];
  const it = list.find((x) => x.id === id);
  if (!it) return json({ error: 'not found' }, 404);
  it.votes++;
  await env.MIRMO_DB.put('feedback', JSON.stringify(list));
  await env.MIRMO_DB.put(k, '1', { expirationTtl: 86400 * 30 });
  return json(it);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if (p === '/api/ca') {
        if (req.method === 'POST') {
          if (req.headers.get('x-admin') !== env.ADMIN_KEY) return json({ error: 'forbidden' }, 403);
          const { ca } = await req.json();
          await env.MIRMO_DB.put('ca', String(ca || '').trim());
        }
        return json({ ca: (await env.MIRMO_DB.get('ca')) || '' });
      }
      if (p === '/api/stats') return json(await stats(env));
      if (p === '/api/feedback') return feedback(req, env);
      const m = p.match(/^\/api\/feedback\/(\w+)\/vote$/);
      if (m && req.method === 'POST') return vote(req, env, m[1]);
      if (p.startsWith('/api/')) return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: e.message }, 500);
    }
    return env.ASSETS.fetch(req);
  }
};
