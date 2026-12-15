const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizedWindows } = require('./quota.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { monitor, parseUsage } = require('./antigravity-usage.cjs');
const context = { module: { exports: {} }, localStorage: { getItem: () => null } };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'management-quota-ledger.js'), 'utf8'), context);
const { officialEntry, buildGroup, historyWindow, historySeries, burnAnalysis, nextReset, poolMembers } = context.module.exports;

const t = key => key;
const now = Date.parse('2026-11-20T20:50:00Z');

test('normalizedWindows preserves stable Antigravity bucket IDs and separates Gemini from Claude/GPT', () => {
  const parsed = normalizedWindows({
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.88, resetTime: '2026-11-27T16:41:16Z' },
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.6, resetTime: '2026-11-20T21:41:16Z' },
        ],
      },
      {
        displayName: 'Claude and GPT models',
        buckets: [
          { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1, resetTime: '2026-11-27T20:48:47Z' },
          { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: '2026-11-21T01:48:47Z' },
        ],
      },
    ],
  });
  assert.deepEqual(parsed.windows.map(w => w.id), ['gemini-weekly', 'gemini-5h', '3p-weekly', '3p-5h']);
  assert.equal(Math.round(parsed.windows[0].remainingPercent), 88);
  assert.equal(parsed.weeklyResetAt, '2026-11-27T16:41:16.000Z');
});

test('Antigravity ledger builds separate Gemini and Claude/GPT columns with Gemini as primary and both 5h sessions retained', () => {
  const quota = {
    status: 'success',
    subscription: { plan: 'pro' },
    groups: [
      {
        id: 'claude-and-gpt-models',
        label: 'Claude and GPT models',
        buckets: [
          { id: '3p-weekly', label: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 1, resetAtMs: now + 7 * 86400000, periodHours: 168 },
          { id: '3p-5h', label: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 1, resetAtMs: now + 5 * 3600000, periodHours: 5 },
        ],
      },
      {
        id: 'gemini-models',
        label: 'Gemini Models',
        buckets: [
          { id: 'gemini-weekly', label: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.88, resetAtMs: now + 6 * 86400000, periodHours: 168 },
          { id: 'gemini-5h', label: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.6, resetAtMs: now + 3600000, periodHours: 5 },
        ],
      },
    ],
  };
  const entry = { type: 'antigravity', file: { auth_index: 'ag-1', name: 'ag.json', disabled: false } };
  const group = buildGroup('antigravity', [entry], { t, quotaFor: () => quota }, now);

  assert.equal(group.columns.length, 2);
  assert.equal(group.primary.bucketId, 'gemini-weekly');
  assert.equal(group.columns[0].bucketId, 'gemini-weekly');
  assert.equal(group.columns[1].bucketId, '3p-weekly');
  assert.equal(group.sessions.length, 2);

  // Legacy Claude/GPT history sample must NOT pollute Gemini history, but SHOULD match Claude/GPT history.
  const legacySampleAccount = {
    id: 'ag-1',
    provider: 'antigravity',
    checkedAt: '2026-11-18T12:00:00Z',
    windows: [{ id: '0-0', label: 'Claude and GPT models · weekly', remainingPercent: 100, resetAt: '2026-11-25T12:00:00Z' }],
  };
  assert.equal(historyWindow(legacySampleAccount, group.columns[0]), undefined);
  assert.equal(historyWindow(legacySampleAccount, group.columns[1])?.id, '0-0');

  const newSampleAccount = {
    id: 'ag-1',
    provider: 'antigravity',
    checkedAt: '2026-11-20T20:50:00Z',
    windows: [
      { id: 'gemini-weekly', label: 'Gemini Models · weekly', remainingPercent: 88, resetAt: '2026-11-27T16:41:16Z' },
      { id: '3p-weekly', label: 'Claude and GPT models · weekly', remainingPercent: 100, resetAt: '2026-11-27T20:48:47Z' },
    ],
  };
  assert.equal(historyWindow(newSampleAccount, group.columns[0])?.remainingPercent, 88);
  assert.equal(historyWindow(newSampleAccount, group.columns[1])?.remainingPercent, 100);
});

test('Claude historySeries and burnAnalysis keep working when one account stops refreshing', () => {
  const entries = ['a', 'b', 'c'].map(id => ({ type: 'claude', file: { auth_index: id, name: `${id}.json`, disabled: false } }));
  const quotas = {
    a: { status: 'success', windows: [{ id: 'seven-day', label: 'Weekly', usedPercent: 26, resetAtMs: now + 2 * 86400000, periodHours: 168 }] },
    b: { status: 'success', windows: [{ id: 'seven-day', label: 'Weekly', usedPercent: 26, resetAtMs: now + 1 * 86400000, periodHours: 168 }] },
    c: { status: 'success', windows: [{ id: 'seven-day', label: 'Weekly', usedPercent: 26, resetAtMs: now + 5 * 86400000, periodHours: 168 }] },
  };
  const group = buildGroup('claude', entries, { t, quotaFor: e => quotas[e.file.auth_index] }, now);
  const samples = [
    // 3 days ago: all 3 accounts present
    {
      at: now - 3 * 86400000,
      accounts: [
        { id: 'a', provider: 'claude', checkedAt: new Date(now - 3 * 86400000).toISOString(), windows: [{ id: 'seven_day', label: 'Weekly', remainingPercent: 0, resetAt: '2026-11-22T01:00:00Z' }] },
        { id: 'b', provider: 'claude', checkedAt: new Date(now - 3 * 86400000).toISOString(), windows: [{ id: 'seven_day', label: 'Weekly', remainingPercent: 0, resetAt: '2026-11-21T09:00:00Z' }] },
        { id: 'c', provider: 'claude', checkedAt: new Date(now - 3 * 86400000).toISOString(), windows: [{ id: 'seven_day', label: 'Weekly', remainingPercent: 90, resetAt: '2026-11-25T14:00:00Z' }] },
      ],
    },
    // Recent samples: account 'a' missing due to invalid_grant error, 'b' and 'c' healthy
    {
      at: now - 20 * 60000,
      accounts: [
        { id: 'b', provider: 'claude', checkedAt: new Date(now - 20 * 60000).toISOString(), windows: [{ id: 'seven_day', label: 'Weekly', remainingPercent: 0, resetAt: '2026-11-21T09:00:00Z' }] },
        { id: 'c', provider: 'claude', checkedAt: new Date(now - 20 * 60000).toISOString(), windows: [{ id: 'seven_day', label: 'Weekly', remainingPercent: 78, resetAt: '2026-11-25T14:00:00Z' }] },
      ],
    },
    {
      at: now - 10 * 60000,
      accounts: [
        { id: 'b', provider: 'claude', checkedAt: new Date(now - 10 * 60000).toISOString(), windows: [{ id: 'seven_day', label: 'Weekly', remainingPercent: 0, resetAt: '2026-11-21T09:00:00Z' }] },
        { id: 'c', provider: 'claude', checkedAt: new Date(now - 10 * 60000).toISOString(), windows: [{ id: 'seven_day', label: 'Weekly', remainingPercent: 76, resetAt: '2026-11-25T14:00:00Z' }] },
      ],
    },
    {
      at: now,
      accounts: [
        { id: 'b', provider: 'claude', checkedAt: new Date(now).toISOString(), windows: [{ id: 'seven_day', label: 'Weekly', remainingPercent: 0, resetAt: '2026-11-21T09:00:00Z' }] },
        { id: 'c', provider: 'claude', checkedAt: new Date(now).toISOString(), windows: [{ id: 'seven_day', label: 'Weekly', remainingPercent: 74, resetAt: '2026-11-25T14:00:00Z' }] },
      ],
    },
  ];

  const series = historySeries(group, samples);
  assert.equal(series.length, 4);
  assert.deepEqual(Array.from(series, p => p.value), [90, 78, 76, 74]);

  const partial = historySeries(group, samples, true);
  const analysis = burnAnalysis(partial, now, ['a', 'b', 'c']);
  assert.equal(analysis.freshCount, 2);
  assert.equal(analysis.staleCount, 1);
  assert.equal(Math.round(analysis.rate), 12); // 4% over 20 minutes = 12%/h
});

const result = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [
  { name: 'Gemini Models', buckets: [
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.64 },
    { id: 'gemini-5h', window: '5h', remaining_fraction: 0 },
    { id: 'unknown', window: 'weekly', remaining_fraction: null }
  ] },
  { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 1 }] }
] } }, response: 'private', email: 'private@example.test' };

test('only a successful official usage report creates the read-only CLI entry', () => {
  const reading = parseUsage(result, now);
  assert.equal(reading.windows.length, 3);
  assert.ok(!JSON.stringify(reading).includes('private'));
  assert.equal(parseUsage({ ...result, status: 'ERROR' }), null);
  assert.equal(parseUsage({ ...result, command: { ...result.command, name: 'chat' } }), null);
  assert.equal(officialEntry(reading, now + 600000), null);
  const entry = officialEntry(reading, now);
  const group = buildGroup('antigravity', [entry], { t, quotaFor: e => e.officialQuota }, now);
  assert.equal(group.primary.sum, 64);
  assert.equal(group.session.sum, 0);
  assert.equal(group.columns[1].sum, 100);
});

test('monitor coalesces concurrent calls and clears a signed-out session', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-test-'));
  const file = path.join(root, 'antigravity-usage.json');
  try {
    let calls = 0;
    const reader = monitor(root, async () => { calls++; return result; });
    await Promise.all([reader.refresh(), reader.refresh()]);
    await reader.refresh();
    assert.equal(calls, 1);
    assert.deepEqual(reader.snapshot(), JSON.parse(fs.readFileSync(file)));
    const signedOut = monitor(root, async () => { calls++; throw Error('sign in'); });
    await signedOut.refresh();
    await signedOut.refresh();
    assert.equal(calls, 2);
    assert.equal(signedOut.snapshot(), null);
    assert.equal(JSON.parse(fs.readFileSync(file)), null);
  } finally { fs.rmSync(file, { force: true }); fs.rmdirSync(root); }
});

test('ledger omits missing, expired, paused and unauthorized readings', () => {
  const weekly = { id: 'seven_day', usedPercent: 40 };
  const ok = { status: 'success', windows: [weekly] };
  const cases = [ok, { status: 'error' }, { status: 'idle' }, { ...ok, windows: [] },
    { ...ok, localCache: { reauthRequired: true } },
    { ...ok, windows: [{ ...weekly, resetAtMs: now }] },
    { ...ok, windows: [{ ...weekly, usedPercent: null }] }, ok];
  const entries = cases.map((quota, i) => ({ quota, type: 'claude', file: { name: String(i), disabled: i === cases.length - 1 } }));
  const group = buildGroup('claude', entries, { t, quotaFor: e => e.quota }, now);
  assert.equal(group.rows.length, 1);
  assert.equal(group.primary.capacity, 100);
  assert.equal(group.primary.sum, 60);
});

test('exhausted accounts keep their reset schedule while unmeasured xAI accounts stay hidden', () => {
  const reset = now + 3600000;
  const groupFor = (type, data) => buildGroup(type, [{ type, file: { auth_index: 'id' } }],
    { t, quotaFor: () => ({ status: 'success', available: false, ...data }) }, now);
  const claude = groupFor('claude', { windows: [
    { id: 'seven-day', usedPercent: 100, resetAtMs: reset, periodHours: 168 }
  ] });
  assert.equal(claude.rows.length, 1);
  assert.equal(claude.primary.capacity, 100);
  assert.equal(claude.primary.sum, 0);
  assert.equal(poolMembers(claude)[0].remaining, 0);
  assert.equal(nextReset(claude, now).at, reset);
  assert.equal(nextReset(claude, now).gain, 100);

  const codex = groupFor('codex', { windows: [
    { id: 'five-hour', usedPercent: 100, resetAtMs: reset, periodHours: 5 },
    { id: 'weekly', usedPercent: 16, resetAtMs: reset + 86400000, periodHours: 168 }
  ] });
  assert.equal(codex.rows.length, 1);
  assert.equal(codex.session.sum, 0);
  assert.equal(codex.session.reset, reset);
  assert.equal(codex.primary.sum, 84);

  const billing = { periodType: 'weekly', resetAtMs: reset, usagePercent: null };
  assert.equal(groupFor('xai', { billing }).rows.length, 0);
  assert.equal(groupFor('xai', { billing: { ...billing, usagePercent: 100 } }).rows.length, 1);
});
