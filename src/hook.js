#!/usr/bin/env node
// Claude Code PreToolUse hook. Every shell command the agent wants to run passes through here.
// Safe commands are allowed at once. Destructive ones open a gate and wait for a human.
process.removeAllListeners('warning');
process.on('warning', (w) => { if (w.name !== 'ExperimentalWarning') console.error(w); });

let raw = '';
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', async () => {
  let input = {};
  try { input = JSON.parse(raw || '{}'); } catch {}
  const command = input?.tool_input?.command || '';
  const taskId = process.env.MIRMO_TASK_ID;
  const { classify, waitForDecision } = await import('./gate.js');
  const reason = classify(command);
  const reply = (decision, why) => {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: why }
    }));
    process.exit(0);
  };
  if (!reason) return reply('allow', 'safe command');
  if (!taskId) return reply('deny', `Blocked: ${reason}. Run it yourself if you really mean it.`);
  const { approved, note } = await waitForDecision(taskId, 'command', `[${reason}] ${command}`);
  if (approved) return reply('allow', `Approved by human${note ? ': ' + note : ''}`);
  return reply('deny', `Denied by human (${reason})${note ? ': ' + note : ''}. Find another way that does not need this command.`);
});
