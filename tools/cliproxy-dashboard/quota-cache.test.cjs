const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const vm = require('node:vm');
const { failureState, retryAfterMs, shouldProbe, claudeWindows } = require('./quota.cjs');
const { claudeCacheResult } = require('./claude-cache.cjs');
const { patchHtml } = require('./patch-management.cjs');

test('native automatic quotas preserve readings, reject old sessions and skip hidden or overlapping updates', async () => {
  let hidden = false, calls = 0, writes = 0, resolve, fail = false;
  const file = { name: 'fixture.json', provider: 'codex', disabled: false };
  const legacy = { name: 'legacy.json', provider: 'antigravity', disabled: false };
  let legacyFetches = 0;
  const state = { cacheGeneration: 0, fileGenerations: {}, codexQuota: {}, setCodexQuota(updater) { writes++; this.codexQuota = updater(this.codexQuota); } };
  const adapter = { filterFn: file => file.provider === 'codex', storeSelector: s => s.codexQuota, storeSetter: 'setCodexQuota',
    fetchQuota: async () => { calls++; await new Promise(r => { resolve = r; }); if (fail) throw Error('HTTP 429'); return { remaining: 90 }; },
    buildSuccessState: data => ({ status: 'success', ...data }) };
  const context = { URL, AbortSignal, setInterval: () => 1, clearInterval() {}, setTimeout() {},
    document: { get hidden() { return hidden; }, addEventListener() {}, removeEventListener() {} } };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'management-quota-bridge.js'), 'utf8'), context);
  const monitor = context.duckweedStartQuotaMonitor({ codex: adapter, claude: { ...adapter, filterFn: () => false }, antigravity: {
    ...adapter, filterFn: file => file.provider === 'antigravity', fetchQuota: async () => { legacyFetches++; }
  }, xai: adapter },
    { getState: () => state }, { getState: () => ({ connectionStatus: 'connected', apiBase: 'http://127.0.0.1:8317' }) },
    { list: async () => ({ files: [file, legacy] }) }, f => f.name, { t: key => key });
  const begin = async () => { const work = monitor.tick(); await new Promise(r => setImmediate(r)); return { work }; };
  let pending = await begin(); await monitor.tick(); assert.equal(calls, 1); resolve(); await pending.work;
  assert.equal(writes, 1); assert.equal(state.codexQuota[file.name].remaining, 90);
  assert.equal(legacyFetches, 0);
  hidden = true; await monitor.tick(); assert.equal(calls, 1); hidden = false;
  pending = await begin(); state.cacheGeneration++; resolve(); await pending.work; assert.equal(writes, 1);
  fail = true; pending = await begin(); resolve(); await pending.work; assert.equal(writes, 1);
  await monitor.tick(); assert.equal(calls, 3, 'rate limited automatic updates must back off');
});

test('Claude retry deadlines survive repeated refreshes and a zero Retry-After', () => {
  const now = Date.parse('2026-10-02T10:00:00Z');
  const rateLimit = Object.assign(new Error('Quota update returned HTTP 429.'), { status: 429, retryAfterMs: 0 });
  let old = { checkedAt: new Date(now - 3600000).toISOString() };
  for (const minutes of [10, 20, 40, 60, 60]) {
    old = { ...old, ...failureState(rateLimit, old, 'claude', now) };
    assert.equal(Date.parse(old.retryAt) - now, minutes * 60000);
    assert.equal(shouldProbe(old, 'claude', now + minutes * 60000 - 1), false);
    assert.equal(shouldProbe(old, 'claude', now + minutes * 60000), true);
  }
  assert.equal(retryAfterMs({ 'rEtRy-AfTeR': ['0'] }, now), 0);
  assert.equal(retryAfterMs({ 'Retry-After': ['7200'] }, now), 7200000);
  assert.equal(retryAfterMs({ 'Retry-After': 'Fri, 02 Oct 2026 12:00:00 GMT' }, now), 7200000);
  assert.equal(retryAfterMs({ 'Retry-After': 'invalid' }, now), 0);
  assert.equal(Date.parse(failureState({ ...rateLimit, message: rateLimit.message, retryAfterMs: 7200000 }, {}, 'claude', now).retryAt) - now, 7200000);
  assert.equal(shouldProbe({ checkedAt: new Date(now).toISOString() }, 'claude', now + 599999), false);
  assert.equal(shouldProbe({ checkedAt: new Date(now).toISOString() }, 'claude', now + 600000), true);
});

test('Claude quota refreshes once across a window reset without overriding Retry-After', () => {
  const now = Date.parse('2026-10-02T10:00:00Z');
  const old = { checkedAt: new Date(now - 60000).toISOString(), windows: [{ id: 'seven_day', resetAt: new Date(now).toISOString() }] };
  assert.equal(shouldProbe(old, 'claude', now - 1), false);
  assert.equal(shouldProbe(old, 'claude', now), true);
  assert.equal(shouldProbe({ ...old, attemptedAt: new Date(now).toISOString() }, 'claude', now + 1), false);
  assert.equal(shouldProbe({ ...old, retryAt: new Date(now + 60000).toISOString() }, 'claude', now), false);
});

test('native grant reads share usage and stop offering a grant from before a claim', async () => {
  const baseUrl = 'https://api.anthropic.com/api/oauth/usage';
  const grantUrl = baseUrl + '?cedar_ember=1&skip_spend=1';
  const session = { apiBase: 'http://127.0.0.1:8317', managementKey: 'fixture-key' };
  const grant = { eligible: true, grants: [{ id: 'fixture-grant' }] };
  let now = Date.now();
  const usage = { cedar_ember: grant, _duckweed_cache: { checkedAt: new Date(now - 2000).toISOString(), cached: true, error: null } };
  const context = { URL, AbortSignal, Date: class extends Date { static now() { return now; } }, fetch: async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:8318/local/claude-quota');
    assert.equal(JSON.parse(options.body).authIndex, 'fixture-index');
    return { ok: true, json: async () => ({ status_code: 200, body: JSON.stringify(usage) }) };
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'management-quota-bridge.js'), 'utf8'), context);
  const fallback = () => assert.fail('Local usage should use the quota monitor');
  const read = url => context.duckweedClaudeQuota({ authIndex: 'fixture-index', method: 'GET', url }, session, fallback);
  assert.equal(context.duckweedIsClaudeUsage({ method: 'GET', url: grantUrl }), true);
  assert.equal(context.duckweedIsClaudeUsage({ method: 'POST', url: grantUrl }), false);
  assert.equal(context.duckweedIsClaudeUsage({ method: 'GET', url: grantUrl.replace('=1', '=0') }), false);
  assert.deepEqual(JSON.parse((await read(grantUrl)).body).cedar_ember, grant);
  usage._duckweed_cache.error = 'Quota update returned HTTP 429.';
  assert.equal((await read(grantUrl)).status_code, 429);
  assert.equal((await read(baseUrl)).status_code, 200);
  usage._duckweed_cache.error = null;
  context.duckweedClaudeGrantUsed('fixture-index');
  assert.deepEqual(JSON.parse((await read(grantUrl)).body).cedar_ember.grants, []);
  assert.deepEqual(JSON.parse((await read(baseUrl)).body).cedar_ember, grant);
  now += 1000;
  usage._duckweed_cache.checkedAt = new Date(now).toISOString();
  assert.deepEqual(JSON.parse((await read(grantUrl)).body).cedar_ember, grant);
});

test('legacy cached windows keep their measured values and are labeled cached', () => {
  const result = claudeCacheResult({ checkedAt: '2026-10-02T09:00:00Z', error: 'Quota update returned HTTP 429.',
    retryAt: '2026-10-02T11:00:00Z', windows: [{ id: 'five_hour', remainingPercent: 97, resetAt: '2026-10-02T14:59:59Z' }] });
  assert.equal(result.status_code, 200);
  const body = JSON.parse(result.body);
  assert.equal(body.five_hour.utilization, 3);
  assert.equal(body._duckweed_cache.cached, true);
  assert.equal(body._duckweed_cache.checkedAt, '2026-10-02T09:00:00Z');
  assert.equal(claudeCacheResult({ errorStatus: 429, error: 'HTTP 429', windows: [] }).status_code, 429);
  const oauth = claudeCacheResult({ checkedAt: '2026-10-02T09:00:00Z', windows: [{ id: 'seven_day_oauth_apps', remainingPercent: 75, resetAt: null }] });
  assert.equal(JSON.parse(oauth.body).seven_day_oauth_apps.utilization, 25);
});

test('both panels share one quota cache and cannot override its cooldown', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cliproxy-quota-cache-test-'));
  fs.writeFileSync(path.join(root, '.management-key'), 'fixture-management-key');
  fs.writeFileSync(path.join(root, '.api-key'), 'fixture-api-key');
  const statePath = path.join(root, 'priority-status.json');
  const oldAccount = { id: 'claude-fixture', name: 'claude.json', provider: 'claude', checkedAt: new Date(Date.now() - 3600000).toISOString(),
    error: 'Quota update returned HTTP 429.', errorStatus: 429, rateLimitFailures: 1, retryAt: new Date(Date.now() + 600000).toISOString(),
    windows: [{ id: 'five_hour', remainingPercent: 97, resetAt: null }], quotaSupported: true };
  fs.writeFileSync(statePath, JSON.stringify({ accounts: [oldAccount] }));
  const probes = [];
  let calls = 0, rateLimited = true, emptyUsage = false;
  const upstream = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    let data;
    if (req.url === '/v0/management/auth-files') data = { files: [{ auth_index: 'claude-fixture', name: 'claude.json', provider: 'claude', status: 'active', disabled: false }] };
    else if (req.url === '/v0/management/api-call') {
      const probe = JSON.parse(body);
      if (probe.url === 'https://api.anthropic.com/api/oauth/profile') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ status_code: 200, body: { account: { has_claude_max: true },
          organization: { rate_limit_tier: 'default_claude_max_5x' } } }));
      }
      calls++;
      probes.push(probe);
      data = rateLimited ? { status_code: 429, header: { 'Retry-After': ['0'] }, body: '{"error":{"message":"Rate limited"}}' }
        : { status_code: 200, header: {}, body: JSON.stringify(emptyUsage ? {} : { five_hour: { utilization: 4, resets_at: null }, extra_usage: { is_enabled: false }, cedar_ember: { eligible: false, grants: [] } }) };
    } else if (req.url === '/v0/management/auth-files/fields') data = {};
    else { res.writeHead(404); return res.end('{}'); }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const portProbe = http.createServer();
  await new Promise(resolve => portProbe.listen(0, '127.0.0.1', resolve));
  const port = portProbe.address().port;
  await new Promise(resolve => portProbe.close(resolve));
  const child = spawn(process.execPath, [path.join(__dirname, 'server.cjs')], { env: { ...process.env,
    CLIPROXY_HOME: root, CLIPROXY_AGY: 'off', CLIPROXY_API_URL: `http://127.0.0.1:${upstream.address().port}`, CLIPROXY_DASHBOARD_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { output += data; });
  const endpoint = `http://127.0.0.1:${port}/local/claude-quota`;
  const headers = { Authorization: 'Bearer fixture-management-key', 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:8317' };
  const request = () => fetch(endpoint, { method: 'POST', headers, body: '{"authIndex":"claude-fixture"}' });
  try {
    for (let i = 0; i < 100 && !output.includes('CLIProxy account panel:'); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(output.includes('CLIProxy account panel:'), output);
    const preflight = await fetch(endpoint, { method: 'OPTIONS', headers: { Origin: headers.Origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), headers.Origin);
    assert.equal((await fetch(endpoint, { method: 'POST', headers: { ...headers, Origin: 'https://example.test' }, body: '{}' })).status, 403);
    assert.equal((await fetch(endpoint, { method: 'POST', headers: { Origin: headers.Origin }, body: '{}' })).status, 401);
    for (let i = 0; i < 3; i++) {
      const response = await request(); assert.equal(response.status, 200);
      const result = await response.json(); assert.equal(result.status_code, 200);
      assert.equal(JSON.parse(result.body)._duckweed_cache.cached, true);
    }
    const planResponse = await fetch(endpoint.replace('claude-quota', 'claude-plan'), {
      method: 'POST', headers, body: '{"authIndex":"claude-fixture"}',
    });
    assert.equal(planResponse.status, 200);
    const plan = await planResponse.json();
    assert.equal(plan.account.has_claude_max, true);
    assert.equal(plan.organization.rate_limit_tier, 'default_claude_max_5x');
    assert.equal(calls, 0, 'profile reads must not bypass the quota retry deadline');
    const expired = JSON.parse(fs.readFileSync(statePath)); expired.accounts[0].retryAt = new Date(Date.now() - 1000).toISOString();
    fs.writeFileSync(statePath, JSON.stringify(expired));
    const limited = await (await request()).json();
    assert.equal(limited.status_code, 200, 'rate limited updates preserve last good readings');
    assert.equal(calls, 1);
    const cooling = JSON.parse(fs.readFileSync(statePath));
    assert.equal(cooling.accounts[0].rateLimitFailures, 2);
    assert.ok(Date.parse(cooling.accounts[0].retryAt) - Date.now() > 19 * 60000);
    await request(); assert.equal(calls, 1);
    rateLimited = false;
    cooling.accounts[0].retryAt = new Date(Date.now() - 1000).toISOString();
    fs.writeFileSync(statePath, JSON.stringify(cooling));
    const recovered = JSON.parse((await (await request()).json()).body);
    assert.equal(calls, 2); assert.equal(recovered.five_hour.utilization, 4);
    assert.equal(recovered._duckweed_cache.error, null);
    assert.deepEqual(recovered.extra_usage, { is_enabled: false });
    assert.deepEqual(recovered.cedar_ember, { eligible: false, grants: [] });
    assert.ok(probes.every(({ url, auth_index }) =>
      url === 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1' && auth_index === 'claude-fixture'));
    assert.equal(JSON.parse(fs.readFileSync(statePath)).accounts[0].rateLimitFailures, 0);
    await request(); assert.equal(calls, 2, 'successful readings are cached for ten minutes');
    emptyUsage = true;
    const due = JSON.parse(fs.readFileSync(statePath));
    due.accounts[0].checkedAt = new Date(Date.now() - 3600000).toISOString();
    fs.writeFileSync(statePath, JSON.stringify(due));
    const invalid = JSON.parse((await (await request()).json()).body);
    assert.equal(calls, 3);
    assert.equal(invalid.five_hour.utilization, 4, 'empty upstream responses preserve the last reported quota');
    assert.match(invalid._duckweed_cache.error, /no usable quota windows/);
    assert.equal(invalid._duckweed_cache.checkedAt, due.accounts[0].checkedAt);
    await request(); assert.equal(calls, 3, 'invalid payloads also respect the persisted cooldown');

  } finally {
    const exited = once(child, 'exit'); child.kill(); await exited;
    await new Promise(resolve => upstream.close(resolve));
    const target = fs.realpathSync(root), temporaryRoot = fs.realpathSync(os.tmpdir());
    assert.equal(path.dirname(target).toLowerCase(), temporaryRoot.toLowerCase());
    assert.ok(path.basename(target).startsWith('cliproxy-quota-cache-test-'));
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test('native management patch blocks Antigravity quota and login while preserving other adapters', async () => {
  const html = fs.readFileSync(path.join(__dirname, 'management-fixture.html'), 'utf8');
  const patched = patchHtml(html);
  assert.equal(patchHtml(patched), patched);
  assert.ok(patched.includes('globalThis.duckweedReadClaudePlan(n,Fm.getState()'));
  assert.throws(() => patchHtml('<html><head></head><body></body></html>'), /left unchanged/);
  const script = [...patched.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)].find(match => match[1].includes('type="module"'))?.[2];
  assert.ok(script, 'the standalone management UI module must be present');
  const checked = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: script, encoding: 'utf8' });
  assert.equal(checked.status, 0, checked.stderr);
  const context = { globalThis: { duckweedStartQuotaMonitor() {} }, CA: {}, jm: {}, Fm: {}, Ay: {}, Dm: {}, ml: {} };
  vm.runInNewContext(script, context);
  assert.equal(context.antigravity.filterFn({ provider: 'antigravity' }), false);
  await assert.rejects(context.antigravity.fetchQuota({}), /official agy CLI/);
  assert.throws(() => context.oauthProvider('antigravity'), /official agy CLI/);
  assert.equal(context.oauthProvider('anthropic'), 'claude');
  assert.deepEqual(Array.from(context.loginOptions, option => option.id), ['codex']);
  assert.ok(patched.includes('children:globalThis.duckweedQuotaNote(e.localCache)'));
  assert.ok(!patched.includes('duckweed-account-panel:v1'));
  assert.ok(!patched.includes("location.replace('http://'"));
  const legacyRedirect = '<!-- duckweed-account-panel:v1 -->\n<script>location.replace("http://127.0.0.1:8318/")</script>\n';
  assert.equal(patchHtml(patched.replace('</head>', legacyRedirect + '</head>')), patched);
});


test('Claude quota exposes all reported windows and rejects invalid utilization', () => {
  const parsed = claudeWindows({ five_hour: { utilization: 20 }, seven_day_oauth_apps: { utilization: 30 },
    seven_day_cowork: { utilization: 40 }, seven_day_opus: { utilization: NaN }, seven_day_sonnet: { utilization: -1 } });
  assert.deepEqual(parsed.windows.map(w => w.id), ['five_hour', 'seven_day_oauth_apps', 'seven_day_cowork']);
  assert.equal(parsed.quotaSupported, true);
  assert.equal(claudeWindows({ five_hour: { utilization: null } }).quotaSupported, false);
});

test('unavailable cached quotas carry the remaining Retry-After without probing', () => {
  const now = Date.parse('2026-10-02T10:00:00Z');
  const limited = claudeCacheResult({ errorStatus: 429, error: 'HTTP 429', retryAt: '2026-10-02T10:10:00Z' }, now);
  assert.equal(limited.status_code, 429);
  assert.deepEqual(limited.header, { 'Retry-After': ['600'] });
  assert.equal(claudeCacheResult({ checkedAt: 'invalid', usage: { five_hour: { utilization: 20 } } }, now).status_code, 503);
  assert.equal(claudeCacheResult({ checkedAt: '2026-10-02T09:00:00Z', usage: { five_hour: null } }, now).status_code, 503);
});

test('invalid Claude grants leave healthy accounts eligible and become due after sign-in', () => {
  const { nextClaudeProbe } = require('./quota.cjs');
  const now = Date.now();
  const files = [
    { provider: 'claude', auth_index: 'invalid', status_message: 'invalid grant (retrying)' },
    { provider: 'claude', auth_index: 'healthy' },
  ];
  const accounts = [{ id: 'invalid', reauthRequired: true, errorStatus: 401, error: 'Sign in again' }];
  assert.equal(nextClaudeProbe(files, accounts, now), 'healthy');
  files[0].status_message = '';
  assert.equal(nextClaudeProbe(files, accounts, now), 'invalid');
  accounts[0].retryAt = new Date(now + 3600000).toISOString();
  assert.equal(nextClaudeProbe(files, accounts, now), 'healthy');
  accounts.push({ id: 'healthy', attemptedAt: new Date(now).toISOString() });
  assert.equal(nextClaudeProbe(files, accounts, now + 1000), null);
});

test('Claude plan cache updates legacy Free badges, follows plan changes and retains the last plan during profile backoff', async t => {
  const { createPlanReader } = require('./claude-plan.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-plan-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const filename = path.join(root, 'claude-plan-cache.json');
  fs.writeFileSync(filename, JSON.stringify({
    active: { profile: { account: { has_claude_max: false, has_claude_pro: false } }, nextRead: Date.now() + 86400000 },
    limited: { profile: null, nextRead: Date.now() + 7200000 },
  }));
  let calls = 0;
  let rateLimited = false;
  let tier = 'default_claude_max_5x';
  const request = async (_, method, payload) => {
    calls++;
    assert.equal(method, 'POST');
    assert.equal(payload.auth_index, 'active');
    assert.equal(payload.url, 'https://api.anthropic.com/api/oauth/profile');
    if (rateLimited) return { status_code: 429, header: { 'Retry-After': ['7200'] } };
    return { status_code: 200, body: { account: { has_claude_max: true, has_claude_pro: false, email: 'private@example.test' },
      organization: { organization_type: 'claude_max', subscription_status: 'active', rate_limit_tier: tier } } };
  };
  const read = createPlanReader(root, request, retryAfterMs);
  const [one, two] = await Promise.all([read('active'), read('active')]);
  assert.equal(one.account.has_claude_max, true);
  assert.deepEqual(one, two);
  assert.equal(calls, 1);
  assert.equal(await read('limited'), null);
  assert.equal(calls, 1);
  assert.ok(!fs.readFileSync(filename, 'utf8').includes('private@example.test'));

  const restarted = createPlanReader(root, request, retryAfterMs);
  tier = 'default_claude_max_20x';
  t.mock.timers.tick(299999);
  assert.equal((await restarted('active')).organization.rate_limit_tier, 'default_claude_max_5x');
  t.mock.timers.tick(1);
  assert.equal((await restarted('active')).organization.rate_limit_tier, 'default_claude_max_20x');
  assert.equal(calls, 2);

  rateLimited = true;
  t.mock.timers.tick(300000);
  const lastPlan = await restarted('active');
  assert.equal(lastPlan.organization.rate_limit_tier, 'default_claude_max_20x');
  const afterError = createPlanReader(root, request, retryAfterMs);
  t.mock.timers.tick(7199999);
  assert.deepEqual(await afterError('active'), lastPlan);
  assert.equal(calls, 3);
  t.mock.timers.tick(1);
  rateLimited = false;
  tier = 'default_claude_max_5x';
  assert.equal((await afterError('active')).organization.rate_limit_tier, tier);
  assert.equal(calls, 4);
});
