#!/usr/bin/env node
// Silence the one-line "SQLite is experimental" notice from Node, keep every other warning.
process.removeAllListeners('warning');
process.on('warning', (w) => { if (w.name !== 'ExperimentalWarning') console.error(w); });

const { main } = await import('../src/cli.js');
main(process.argv.slice(2)).catch((e) => {
  console.error(`\x1b[31m✗\x1b[0m ${e.message}`);
  process.exit(1);
});
