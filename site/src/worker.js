// MIRMO site backend: static site, live stats, holder-weighted roadmap votes, remote approvals relay and CA,
// all on one Worker with its own KV.
import { recoverAddress } from './sig.js';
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
  const item = { id: crypto.randomUUID().slice(0, 8), text, handle, at: Date.now(), weight: 0, voters: 0 };
  list.unshift(item);
  await env.MIRMO_DB.put('feedback', JSON.stringify(list.slice(0, 300)));
  return json(item);
}

// ---------- $MIRMO on Robinhood Chain
const ADDR = /^0x[0-9a-f]{40}$/;
async function rpc(env, method, params) {
  if (!env.RH_RPC) throw new Error('RPC not configured');
  const r = await fetch(env.RH_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || 'rpc error');
  return j.result;
}
const call = (env, to, data) => rpc(env, 'eth_call', [{ to, data }, 'latest']);
async function token(env) {
  const ca = ((await env.MIRMO_DB.get('ca')) || '').toLowerCase();
  if (!ADDR.test(ca)) throw new Error('Token not live yet.');
  return cached(env, `tok:${ca}`, 3600, async () => {
    const [dec, sup] = await Promise.all([call(env, ca, '0x313ce567'), call(env, ca, '0x18160ddd')]);
    const decimals = Number(BigInt(dec));
    return { ca, decimals, supply: (BigInt(sup) / 10n ** BigInt(decimals)).toString() };
  });
}
async function balanceOf(env, addr) {
  const t = await token(env);
  const raw = BigInt(await call(env, t.ca, '0x70a08231' + addr.slice(2).padStart(64, '0')));
  return { tokens: Number(raw / 10n ** BigInt(t.decimals)), t };
}
// minimum balance for holder features: REMOTE_MIN_BPS of supply (basis points, default 1 = 0.01%)
const remoteMin = (env, t) => Math.ceil(Number(t.supply) * Number(env.REMOTE_MIN_BPS || 1) / 10000);

// a signed message proves the wallet; it must name the action and be recent
function verifySigned(body, action, maxAgeMs) {
  const msg = String(body.message || ''), sig = String(body.signature || '');
  const addr = recoverAddress(msg, sig).toLowerCase();
  const lines = Object.fromEntries(msg.split('\n').slice(1).map((l) => { const i = l.indexOf(': '); return [l.slice(0, i), l.slice(i + 2)]; }));
  if (!msg.startsWith(`MIRMO ${action}\n`)) throw new Error('Wrong message.');
  if ((lines.Address || '').toLowerCase() !== addr) throw new Error('Signature does not match the address.');
  const at = Date.parse(lines.Time || '');
  if (!(at > Date.now() - maxAgeMs && at < Date.now() + 120000)) throw new Error('Signature expired, sign again.');
  return { addr, lines };
}

async function holder(env, addr) {
  addr = addr.toLowerCase();
  if (!ADDR.test(addr)) return json({ error: 'bad address' }, 400);
  const { tokens, t } = await balanceOf(env, addr);
  return json({ address: addr, balance: tokens, supply: t.supply, remoteMin: remoteMin(env, t), ca: t.ca });
}

// roadmap vote: weight = $MIRMO held at vote time, one vote per wallet per item
async function vote(req, env, id) {
  const b = await req.json().catch(() => ({}));
  let v;
  try { v = verifySigned(b, 'vote', 10 * 60000); } catch (e) { return json({ error: e.message }, 401); }
  if (v.lines.Item !== id) return json({ error: 'Wrong item.' }, 400);
  const k = `v:${id}:${v.addr}`;
  if (await env.MIRMO_DB.get(k)) return json({ error: 'This wallet already voted on this.' }, 429);
  const { tokens } = await balanceOf(env, v.addr);
  if (tokens < 1) return json({ error: 'Hold $MIRMO to vote.' }, 403);
  const list = (await env.MIRMO_DB.get('feedback', 'json')) || [];
  const it = list.find((x) => x.id === id);
  if (!it) return json({ error: 'not found' }, 404);
  it.weight = (it.weight || 0) + tokens;
  it.voters = (it.voters || 0) + 1;
  await env.MIRMO_DB.put('feedback', JSON.stringify(list));
  await env.MIRMO_DB.put(k, String(tokens));
  return json(it);
}

// ---------- remote approvals relay
// The CLI holds a random device token and shares it only through the link it prints (in the URL fragment).
// The relay keys everything by sha256(token); decisions require a holder signature.
async function devKey(req) {
  const tok = req.headers.get('x-mirmo-device') || '';
  if (!/^[A-Za-z0-9_-]{32,64}$/.test(tok)) return null;
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(tok));
  return Array.from(new Uint8Array(h).slice(0, 16), (x) => x.toString(16).padStart(2, '0')).join('');
}
async function relay(req, env, op) {
  const dev = await devKey(req);
  if (!dev) return json({ error: 'bad device' }, 401);
  const PK = `relay:${dev}:pending`, DK = `relay:${dev}:dec`;
  const TTL = { expirationTtl: 86400 * 2 };
  if (op === 'sync' && req.method === 'POST') {          // CLI: publish pending gates, collect decisions
    const b = await req.json().catch(() => ({}));
    if (Array.isArray(b.pending)) {
      const pending = b.pending.slice(0, 50).map((g) => ({ id: String(g.id).slice(0, 40), kind: String(g.kind).slice(0, 20), detail: String(g.detail).slice(0, 1500), title: String(g.title || '').slice(0, 160), ts: Number(g.ts) || 0 }));
      await env.MIRMO_DB.put(PK, JSON.stringify({ at: Date.now(), name: String(b.name || '').slice(0, 60), pending }), TTL);
    }
    const dec = (await env.MIRMO_DB.get(DK, 'json')) || [];
    if (dec.length) await env.MIRMO_DB.delete(DK);
    return json({ decisions: dec });
  }
  if (op === 'pending' && req.method === 'GET') {        // phone: read what waits
    return json((await env.MIRMO_DB.get(PK, 'json')) || { at: 0, pending: [] });
  }
  if (op === 'decide' && req.method === 'POST') {        // phone: approve / deny, holders only
    const b = await req.json().catch(() => ({}));
    let v;
    try { v = verifySigned(b, 'remote', 12 * 3600000); } catch (e) { return json({ error: e.message }, 401); }
    if (v.lines.Device !== dev) return json({ error: 'Signature is for another device.' }, 401);
    const { tokens, t } = await balanceOf(env, v.addr);
    const min = remoteMin(env, t);
    if (tokens < min) return json({ error: `Remote approvals need ${min.toLocaleString('en-US')} $MIRMO in this wallet.` }, 403);
    const cur = (await env.MIRMO_DB.get(PK, 'json')) || { pending: [] };
    if (!cur.pending.some((g) => g.id === b.gate)) return json({ error: 'This gate is no longer waiting.' }, 404);
    const dec = (await env.MIRMO_DB.get(DK, 'json')) || [];
    dec.push({ id: String(b.gate), approved: !!b.approved, note: String(b.note || '').slice(0, 500), by: v.addr, at: Date.now() });
    await env.MIRMO_DB.put(DK, JSON.stringify(dec.slice(-100)), TTL);
    cur.pending = cur.pending.filter((g) => g.id !== b.gate);
    await env.MIRMO_DB.put(PK, JSON.stringify(cur), TTL);
    return json({ ok: true });
  }
  return json({ error: 'not found' }, 404);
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
      const h = p.match(/^\/api\/holder\/(0x[0-9a-fA-F]{40})$/);
      if (h) return holder(env, h[1]);
      const r = p.match(/^\/api\/relay\/(sync|pending|decide)$/);
      if (r) return relay(req, env, r[1]);
      if (p === '/remote') return env.ASSETS.fetch(new Request(new URL('/remote.html', url), req));
      if (p.startsWith('/api/')) return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: e.message }, 500);
    }
    return env.ASSETS.fetch(req);
  }
};
