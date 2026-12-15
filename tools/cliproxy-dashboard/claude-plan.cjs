const fs = require('node:fs');
const path = require('node:path');
const PLAN_REFRESH_MS = 5 * 60 * 1000;
const PLAN_RETRY_MS = 10 * 60 * 1000;

// Cache only the fields used by the plan badge. Reset confirmations fetch a live profile.
function createPlanReader(root, management, retryAfterMs, clock = Date.now) {
  const filename = path.join(root, 'claude-plan-cache.json');
  const pending = new Map();
  let records;
  try { records = JSON.parse(fs.readFileSync(filename, 'utf8')) || {}; }
  catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; records = {}; }

  async function update(id) {
    const now = clock();
    const old = records[id];
    let profile = old?.profile || null;
    let checkedAt = old?.checkedAt || 0;
    // The legacy cache stored successful reads with a 24-hour expiry.
    // Recheck those profiles, while preserving legacy retry deadlines without a profile.
    const retryAt = old?.retryAt ?? (profile ? 0 : old?.nextRead || 0);
    if (now < retryAt || now < checkedAt + PLAN_REFRESH_MS) return profile;
    let delay = PLAN_RETRY_MS;
    try {
      const result = await management('/api-call', 'POST', { auth_index: id, method: 'GET',
        url: 'https://api.anthropic.com/api/oauth/profile',
        header: { Authorization: 'Bearer $TOKEN$', 'anthropic-beta': 'oauth-2025-04-20',
          'User-Agent': 'claude-cli/2.1.322 (external, cli)', Accept: 'application/json' } });
      if (result.status_code === 200) {
        const data = typeof result.body === 'string' ? JSON.parse(result.body) : result.body;
        const { account, organization } = data || {};
        if (!account && !organization) throw new Error('Claude returned an empty profile.');
        profile = { account: { has_claude_max: account?.has_claude_max, has_claude_pro: account?.has_claude_pro },
          organization: { organization_type: organization?.organization_type, subscription_status: organization?.subscription_status,
            rate_limit_tier: organization?.rate_limit_tier } };
        checkedAt = clock();
        delay = 0;
      } else delay = Math.max(delay, retryAfterMs(result.header));
    } catch (error) { delay = Math.max(delay, error.retryAfterMs || 0); }
    records[id] = { profile, checkedAt, retryAt: delay ? clock() + delay : 0 };
    const temp = filename + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(records), { flush: true });
    fs.renameSync(temp, filename);
    return profile;
  }
  return id => {
    if (!pending.has(id)) pending.set(id, update(id).finally(() => pending.delete(id)));
    return pending.get(id);
  };
}
module.exports = { createPlanReader };
