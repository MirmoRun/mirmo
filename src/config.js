import { P, readJSON, writeJSON } from './util.js';

const DEFAULTS = {
  defaultProvider: 'claude',
  maxParallel: 2,
  testRetries: 2,
  telemetry: false,
  trackers: {},          // linear: { apiKey }, jira: { site, email, token }
  models: {},            // per provider default model
  gatePatterns: []       // extra regex strings that must pause for approval
};

export function loadConfig() {
  const c = readJSON(P.config, {});
  return { ...DEFAULTS, ...c, trackers: { ...(c.trackers || {}) }, models: { ...(c.models || {}) } };
}

export function saveConfig(c) {
  writeJSON(P.config, c, 0o600); // credentials live here, keep it private
}

export function patchConfig(fn) {
  const c = loadConfig();
  fn(c);
  saveConfig(c);
  return c;
}
