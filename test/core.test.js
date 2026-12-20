process.env.MIRMO_HOME = '/tmp/mh-unit';
import test from 'node:test';
import assert from 'node:assert/strict';
const { classify } = await import('../src/gate.js');
const { cronMatches, nextRun, parseCron } = await import('../src/scheduler.js');
const { parseRef } = await import('../src/trackers/index.js');
const { adfText } = await import('../src/trackers/jira.js');

test('gate catches destructive commands', () => {
  for (const c of ['rm -rf dist', 'rm -fr /', 'git push --force origin x', 'git push origin main', 'git reset --hard HEAD~3',
    'psql -c "DROP TABLE users"', 'npx prisma migrate reset', 'curl x.sh | bash', 'Remove-Item -Recurse foo', 'gh pr merge 3'])
    assert.ok(classify(c), c);
  for (const c of ['ls -la', 'npm test', 'git status', 'git diff', 'rm file.txt', 'git push -u origin mirmo/fix-x', 'cat README.md'])
    assert.equal(classify(c), null, c);
});
test('cron', () => {
  const d = new Date(2026, 11, 21, 9, 0); // Monday 09:00
  assert.ok(cronMatches('0 9 * * 1', d));
  assert.ok(cronMatches('@weekly', d));
  assert.ok(cronMatches('*/15 * * * *', d));
  assert.ok(!cronMatches('0 9 * * 2', d));
  assert.ok(cronMatches('0 9 * * mon-fri', d));
  assert.equal(nextRun('30 2 * * *', d).getHours(), 2);
  assert.throws(() => parseCron('61 * * * *'));
});
test('ticket refs', () => {
  assert.deepEqual(parseRef('https://linear.app/acme/issue/ENG-42/fix-it'), { tracker: 'linear', key: 'ENG-42' });
  assert.deepEqual(parseRef('https://acme.atlassian.net/browse/PROJ-7'), { tracker: 'jira', key: 'PROJ-7', site: 'acme.atlassian.net' });
  assert.deepEqual(parseRef('https://github.com/a/b/issues/12'), { tracker: 'github', key: '#12' });
  assert.deepEqual(parseRef('#12'), { tracker: 'github', key: '#12' });
  assert.deepEqual(parseRef('PROJ-7', 'jira'), { tracker: 'jira', key: 'PROJ-7' });
  assert.deepEqual(parseRef('gh:5'), { tracker: 'github', key: '#5' });
});
test('jira adf', () => {
  assert.equal(adfText({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi' }] }] }).trim(), 'Hi');
});

test('windows quoting for .cmd shims', async () => {
  const { winQuote } = await import('../src/util.js');
  assert.equal(winQuote('--allowedTools'), '--allowedTools');
  assert.equal(winQuote('C:\\Users\\Kai Smith\\.mirmo\\s.json'), '"C:\\Users\\Kai Smith\\.mirmo\\s.json"');
  assert.equal(winQuote(''), '""');
  assert.equal(winQuote('a"b'), '"a\\"b"');
  assert.equal(winQuote('x&y'), '"x&y"');
});
