(() => {
  'use strict';
  const usageUrl = 'https://api.anthropic.com/api/oauth/usage';
  const grantUrl = usageUrl + '?cedar_ember=1&skip_spend=1';
  const usedAt = new Map();
  globalThis.duckweedIsClaudeUsage = request => request.method === 'GET' && [usageUrl, grantUrl].includes(request.url);
  globalThis.duckweedReadClaudePlan = async (authIndex, session, fallback) => {
    let api;
    try { api = new URL(session.apiBase); } catch { return fallback(); }
    if (!['http://127.0.0.1:8317', 'http://localhost:8317'].includes(api.origin)) return fallback();
    const response = await fetch(`http://${api.hostname}:8318/local/claude-plan`, {
      method: 'POST', headers: { Authorization: `Bearer ${session.managementKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ authIndex }), signal: AbortSignal.timeout(30000)
    });
    if (!response.ok) throw new Error('Unable to read the account plan.');
    return { statusCode: 200, body: await response.json() };
  };
  globalThis.duckweedClaudeGrantUsed = authIndex => usedAt.set(authIndex, Date.now());
  globalThis.duckweedClaudeQuota = async (payload, session, fallback) => {
    let api;
    try { api = new URL(session.apiBase); } catch { return fallback(); }
    if (!['http://127.0.0.1:8317', 'http://localhost:8317'].includes(api.origin)) return fallback();
    const authIndex = payload.authIndex || payload.auth_index;
    let response;
    try {
      response = await fetch(`http://${api.hostname}:8318/local/claude-quota`, {
        method: 'POST', headers: { Authorization: `Bearer ${session.managementKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ authIndex }), signal: AbortSignal.timeout(30000),
      });
    } catch {
      throw new Error('The local quota monitor is unavailable. Run cliproxy start and try again.');
    }
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Unable to read the cached quota.');
    if (payload.url === grantUrl && result.status_code === 200) {
      const usage = JSON.parse(result.body);
      const metadata = usage._duckweed_cache;
      const checkedAt = Date.parse(metadata?.checkedAt);
      if (metadata?.reauthRequired) return { ...result, status_code: 401 };
      if (metadata?.error?.includes('HTTP 429')) return { ...result, status_code: 429 };
      if (metadata?.error || !Number.isFinite(checkedAt) || Date.now() - checkedAt > 11 * 60 * 1000 || !usage.cedar_ember) {
        return { ...result, status_code: 503 };
      }
      if (checkedAt <= (usedAt.get(authIndex) ?? 0)) {
        // Wait for a post-claim provider reading before offering another grant.
        return { ...result, body: JSON.stringify({ cedar_ember: { eligible: true, grants: [] } }) };
      }
    }
    return result;
  };
  globalThis.duckweedQuotaNote = (cache) => {
    const format = value => new Date(value).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const parts = [`Cached quota from ${format(cache.checkedAt)}.`];
    if (cache.reauthRequired) parts.push('Sign in to this Claude account again to resume quota updates.');
    else if (cache.error) parts.push(/429/.test(cache.error) ? 'Refresh rate limited.' : 'Refresh unavailable.');
    if (cache.retryAt) parts.push(`Retry after ${format(cache.retryAt)}.`);
    return parts.join(' ');
  };
  globalThis.duckweedStartQuotaMonitor = (adapters, quotaStore, authStore, filesApi, cacheKey, i18n) => {
    globalThis.duckweedAccountNames = async (id, name) => {
      const session = authStore.getState(), api = new URL(session.apiBase);
      if (!['http://127.0.0.1:8317', 'http://localhost:8317'].includes(api.origin)) throw new Error('Account names are available for the local proxy.');
      const save = id !== undefined;
      const response = await fetch(`http://${api.hostname}:8318/local/${save ? 'account-name' : 'account-names'}`, {
        method: save ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${session.managementKey}`, ...(save ? { 'Content-Type': 'application/json' } : {}) },
        ...(save ? { body: JSON.stringify({ id, name }) } : {}), signal: AbortSignal.timeout(10000), cache: 'no-store'
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Unable to save the account name.');
      globalThis.duckweedLedger?.setNames(result.names || {});
      return result.names || {};
    };
    globalThis.duckweedReadAgy = async () => {
      const session = authStore.getState();
      if (session.connectionStatus !== 'connected') return null;
      const api = new URL(session.apiBase);
      if (!['http://127.0.0.1:8317', 'http://localhost:8317'].includes(api.origin)) return null;
      const response = await fetch('http://' + api.hostname + ':8318/local/antigravity-usage', {
        headers: { Authorization: 'Bearer ' + session.managementKey }, signal: AbortSignal.timeout(5000), cache: 'no-store'
      });
      const data = response.ok ? await response.json() : null;
      const active = authStore.getState();
      return active.connectionStatus === 'connected' && active.apiBase === session.apiBase &&
        active.managementKey === session.managementKey ? data : null;
    };
    globalThis.duckweedLoadQuotaHistory = async () => {
      const session = authStore.getState();
      const api = new URL(session.apiBase);
      if (!['http://127.0.0.1:8317', 'http://localhost:8317'].includes(api.origin)) throw new Error('Quota history is available for the local proxy.');
      const response = await fetch(`http://${api.hostname}:8318/local/quota-history`, {
        headers: { Authorization: `Bearer ${session.managementKey}` }, signal: AbortSignal.timeout(10000), cache: 'no-store'
      });
      if (response.status === 401) throw new Error('Sign in to the local manager again to load quota history.');
      if (!response.ok) throw new Error(`Unable to read quota history (HTTP ${response.status}).`);
      return response.json();
    };
    let busy = false;
    const retries = new Map();
    const tick = async () => {
      const session = authStore.getState();
      if (busy || document.hidden || session.connectionStatus !== 'connected') return;
      let api;
      try { api = new URL(session.apiBase); } catch { return; }
      if (!['http://127.0.0.1:8317', 'http://localhost:8317'].includes(api.origin)) return;
      busy = true;
      const generation = quotaStore.getState().cacheGeneration;
      try {
        const { files = [] } = await filesApi.list();
        await Promise.all(files.filter(file => !file.disabled).map(async file => {
          const key = cacheKey(file);
          if (Date.now() < (retries.get(key) || 0)) return;
          const adapter = ['claude', 'codex', 'xai'].map(type => adapters[type]).find(item => item.filterFn(file));
          if (!adapter || adapter.storeSelector(quotaStore.getState())[key]?.status === 'loading') return;
          const fileGeneration = quotaStore.getState().fileGenerations[file.name];
          try {
            const translate = typeof i18n?.t === 'function' ? i18n.t.bind(i18n) : key => key;
            const data = await adapter.fetchQuota(file, translate);
            const state = quotaStore.getState();
            if (state.cacheGeneration !== generation || state.fileGenerations[file.name] !== fileGeneration) return;
            state[adapter.storeSetter](previous => ({ ...previous, [key]: adapter.buildSuccessState(data) }));
            retries.delete(key);
          } catch (error) {
            // Preserve the last reading and avoid repeated rate limited requests.
            retries.set(key, Date.now() + (/429/.test(String(error)) ? 600000 : 60000));
          }
        }));
      } catch { /* The next scheduled update will retry a disconnected server. */ }
      finally { busy = false; }
    };
    globalThis.duckweedRefreshQuotas = tick;
    const unsubscribe = authStore.subscribe?.(() => { void tick(); });
    const timer = setInterval(tick, 60000);
    document.addEventListener('visibilitychange', tick);
    setTimeout(tick, 1000);
    return { tick, stop() { unsubscribe?.(); clearInterval(timer); document.removeEventListener('visibilitychange', tick); } };
  };
})();
