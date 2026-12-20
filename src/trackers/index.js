import linear from './linear.js';
import jira from './jira.js';
import github from './github.js';
import { loadConfig } from '../config.js';

export const TRACKERS = { linear, jira, github };

// Accepts: ENG-42, #12, 12, linear:ENG-42, jira:PROJ-7, github:#12, or a full issue URL.
export function parseRef(input, fallbackTracker) {
  const s = String(input || '').trim();
  if (!s) return null;
  let m;
  if ((m = s.match(/linear\.app\/[^/]+\/issue\/([A-Z][A-Z0-9]*-\d+)/i))) return { tracker: 'linear', key: m[1].toUpperCase() };
  if ((m = s.match(/([\w-]+\.atlassian\.net)\/browse\/([A-Z][A-Z0-9]*-\d+)/i))) return { tracker: 'jira', key: m[2].toUpperCase(), site: m[1] };
  if ((m = s.match(/github\.com\/[^/]+\/[^/]+\/issues\/(\d+)/i))) return { tracker: 'github', key: `#${m[1]}` };
  if ((m = s.match(/^(linear|jira|github|gh):(.+)$/i))) {
    const tr = m[1].toLowerCase() === 'gh' ? 'github' : m[1].toLowerCase();
    return { tracker: tr, key: tr === 'github' ? `#${m[2].replace(/^#/, '')}` : m[2].toUpperCase() };
  }
  if ((m = s.match(/^#?(\d+)$/))) return { tracker: 'github', key: `#${m[1]}` };
  if (/^[A-Z][A-Z0-9]*-\d+$/i.test(s)) return { tracker: fallbackTracker === 'jira' ? 'jira' : fallbackTracker === 'linear' ? 'linear' : guess(), key: s.toUpperCase() };
  return null;
}
function guess() {
  const t = loadConfig().trackers;
  if (t.linear && !t.jira) return 'linear';
  if (t.jira && !t.linear) return 'jira';
  return 'linear';
}

export async function fetchTicket(ref, cwd) {
  const tr = TRACKERS[ref.tracker];
  return tr.get(loadConfig().trackers[ref.tracker], ref.key, cwd);
}
export async function listTickets(tracker, { scope, cwd } = {}) {
  return TRACKERS[tracker].list(loadConfig().trackers[tracker], { scope, cwd });
}
export async function commentTicket(ref, body, cwd) {
  return TRACKERS[ref.tracker].comment(loadConfig().trackers[ref.tracker], ref.key, body, cwd);
}
export async function moveTicket(ref, state, cwd) {
  return TRACKERS[ref.tracker].moveTo(loadConfig().trackers[ref.tracker], ref.key, state, cwd);
}
export async function trackerWhoami(tracker, cwd) {
  return TRACKERS[tracker].whoami(loadConfig().trackers[tracker], cwd);
}
