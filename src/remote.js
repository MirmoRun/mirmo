// Remote approvals: mirror pending gates to the mirmo.run relay so a $MIRMO holder can approve or deny
// from a phone. Off by default. Turn on with `mirmo remote on`; the device token never leaves this machine
// except inside the link you open yourself.
import crypto from 'node:crypto';
import { loadConfig, patchConfig } from './config.js';
import { Gates } from './db.js';
import { BRAND } from './brand.js';

const DEFAULT_URL = process.env.MIRMO_RELAY_URL || 'https://mirmo.run';
let lastSync = 0, lastSent = null, busy = false;

export function remoteInfo() {
  const r = loadConfig().remote;
  if (!r?.token) return null;
  return { ...r, link: `${r.url}/remote#${r.token}` };
}

export function remoteOn({ url, name } = {}) {
  const cur = loadConfig().remote;
  const token = cur?.token || crypto.randomBytes(24).toString('base64url');
  patchConfig((c) => { c.remote = { token, url: (url || cur?.url || DEFAULT_URL).replace(/\/$/, ''), name: name || cur?.name || '' }; });
  lastSent = null;
  return remoteInfo();
}

export function remoteOff() {
  patchConfig((c) => { delete c.remote; });
  lastSent = null;
}

// Push pending gates when they change, pull decisions while anything waits. Cheap when idle: no call at all.
export async function syncRemote({ force = false } = {}) {
  const r = loadConfig().remote;
  if (!r?.token || busy) return;
  if (!force && Date.now() - lastSync < 3000) return;
  const pending = Gates.pending().map((g) => ({ id: g.id, kind: g.kind, detail: g.detail, title: g.title || '', ts: g.ts }));
  const sig = JSON.stringify(pending.map((g) => g.id));
  if (!pending.length && lastSent === '[]') return;   // nothing waits and the relay already knows
  busy = true; lastSync = Date.now();
  try {
    const res = await fetch(`${r.url}/api/relay/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mirmo-device': r.token, 'user-agent': `${BRAND.cli}-cli` },
      body: JSON.stringify(sig === lastSent ? {} : { pending, name: r.name })
    });
    if (!res.ok) return;
    lastSent = sig;
    const { decisions = [] } = await res.json();
    if (decisions.length) {
      const { decideGate } = await import('./engine.js');
      for (const d of decisions) {
        const g = Gates.get(d.id);
        if (!g || g.status !== 'pending') continue;
        const by = d.by ? `via phone ${d.by.slice(0, 6)}…${d.by.slice(-4)}` : 'via phone';
        decideGate(d.id, !!d.approved, d.note ? `${d.note} (${by})` : by);
        lastSent = null;   // the pending list changed
      }
    }
  } catch { /* offline: gates still work locally */ }
  finally { busy = false; }
}
