const fs = require('node:fs');
const path = require('node:path');
const marker = '<!-- duckweed-claude-quota-cache:v1 -->';
const autoMarker = '<!-- duckweed-native-auto-quota:v1 -->';
function panelEntry(html) {
  return html.replace(/<!-- duckweed-account-panel:v1 -->\s*<script>[\s\S]*?<\/script>\s*/g, '');
}

function autoQuota(html) {
  const bridge = fs.readFileSync(path.join(__dirname, 'management-quota-bridge.js'), 'utf8');
  html = html.replace(/<!-- duckweed-claude-quota-cache:v1 -->\s*<script>[\s\S]*?<\/script>/, () => `${marker}\n<script>\n${bridge}\n</script>`);
  if (html.includes(autoMarker)) return html;
  const before = 'wA=e=>jm.getState()[e.storeSetter]';
  if (html.split(before).length !== 2) throw new Error('Management UI version differs from the tested automatic quota patch. The file was left unchanged.');
  html = html.replace(before, 'duckweedAutoQuota=globalThis.duckweedStartQuotaMonitor(CA,jm,Fm,Ay,Dm,ml),'+before);
  return html.replace('</head>', `${autoMarker}\n<style>*,*::before,*::after{box-shadow:none!important;text-shadow:none!important}</style>\n</head>`);
}
function shareClaudeGrantReads(html) {
  if (!html.includes('useClaudeReset:') || html.includes('globalThis.duckweedIsClaudeUsage(e)')) return html;
  const replacements = [
    ['e.url===`https://api.anthropic.com/api/oauth/usage`?await globalThis.duckweedClaudeQuota',
      'globalThis.duckweedIsClaudeUsage(e)?await globalThis.duckweedClaudeQuota'],
    ['CN.includes(a))return a',
      'CN.includes(a)){if(a===`reset`||a===`already_used`)globalThis.duckweedClaudeGrantUsed(e);return a}'],
    ['Pg={"User-Agent":`claude-cli/2.1.280 (external, cli)`', 'Pg={"User-Agent":`claude-cli/2.1.322 (external, cli)`'],
    ['throw new wN(`upstream`);return n.body', 'throw new wN(n.statusCode===429?`rate_limited`:`upstream`);return n.body'],
    ['i()&&(h(e),b(``))},()=>{i()&&b(`read_error`)}',
      'i()&&(h(e),b(e.eligible?``:`ineligible`))},e=>{i()&&b(e?.code===`rate_limited`?`rate_limited`:`read_error`)}'],
  ];
  for (const [before, after] of replacements) {
    if (html.split(before).length !== 2) {
      throw new Error('Management UI version differs from the tested Claude reset patch. The file was left unchanged.');
    }
    html = html.replace(before, () => after);
  }
  return html;
}
function shareClaudePlanReads(html) {
  const maxPlan = 'if(r)return`plan_max`;let i=dk(e.account?.has_claude_pro)';
  const maxTier = 'if(r){let t=c_(e.organization?.rate_limit_tier)?.toLowerCase();return /^(?:default_)?claude_max_5x$/.test(t)?`plan_max5`:/^(?:default_)?claude_max_20x$/.test(t)?`plan_max20`:`plan_max`}let i=dk(e.account?.has_claude_pro)';
  if (html.split(maxPlan).length === 2) html = html.replace(maxPlan, () => maxTier);
  if (html.includes('globalThis.duckweedReadClaudePlan(')) return html;
  // Match the plan badge only. The organization lookup before a reset must remain live.
  const session = html.match(/globalThis\.duckweedClaudeQuota\(e,([\w$]+)\.getState\(\)/)?.[1];
  const badge = /(Promise\.allSettled\(\[([\w$]+)\.request\(\{authIndex:n,method:`GET`,url:[\w$]+,header:\{\.\.\.[\w$]+\}\}\),)(\2\.request\(\{authIndex:n,method:`GET`,url:[\w$]+,header:\{\.\.\.[\w$]+\}\}\))(\]\);if\(r\.status===`rejected`\))/;
  if (!session || !badge.test(html)) return html;
  return html.replace(badge, (_, first, client, profile, end) =>
    first + `globalThis.duckweedReadClaudePlan(n,${session}.getState(),()=>${profile})` + end);
}
function disableAntigravityProxy(html) {
  const quotaPrefix = 'type:`antigravity`,i18nPrefix:`antigravity_quota`,';
  const quotaEnd = ',storeSelector:e=>e.antigravityQuota';
  const quotaStart = html.indexOf(quotaPrefix);
  const end = html.indexOf(quotaEnd, quotaStart);
  const oauthReturn = 'throw Error(`Invalid OAuth provider`);return t===`anthropic`?`claude`:t';
  const oauthGuard = 'throw Error(`Invalid OAuth provider`);if(t===`antigravity`)throw Error(`Use the official agy CLI in Duckweed.`);return t===`anthropic`?`claude`:t';
  if (quotaStart < 0 || end < 0 || html.indexOf(quotaPrefix, quotaStart + 1) >= 0 ||
      !html.slice(quotaStart, end).includes('fetchQuota:') || !(html.includes(oauthReturn) || html.includes(oauthGuard))) {
    throw new Error('Management UI version differs from the tested Antigravity patch. The file was left unchanged.');
  }
  const disabled = 'filterFn:()=>false,fetchQuota:async()=>{throw Error(`Use the official agy CLI in Duckweed.`)}';
  return (html.slice(0, quotaStart) + quotaPrefix + disabled + html.slice(end))
    .replace(oauthReturn, oauthGuard)
    .replace(/,\{kind:`builtin`,id:`antigravity`,titleKey:`auth_login\.antigravity_oauth_title`,icon:[\w$]+\}/, '');
}
function patchHtml(html) {
  if (html.includes(marker)) {
    const patched = disableAntigravityProxy(autoQuota(panelEntry(html)));
    return shareClaudePlanReads(shareClaudeGrantReads(require('./patch-ledger.cjs').enhanceLedger(patched)));
  }
  const replacements = [
    ['qp={request:async(e,t)=>{let n=await W.post(`/requests/api-call`,e,t)',
      'qp={request:async(e,t)=>{let n=e.url===`https://api.anthropic.com/api/oauth/usage`?await globalThis.duckweedClaudeQuota(e,Fm.getState(),()=>W.post(`/requests/api-call`,e,t)):await W.post(`/requests/api-call`,e,t)'],
    ['return{windows:s,extraUsage:o.extra_usage,planType:c}},storeSelector:e=>e.claudeQuota',
      'return{windows:s,extraUsage:o.extra_usage,planType:c,localCache:o._duckweed_cache}},storeSelector:e=>e.claudeQuota'],
    ['storeSetter:`setClaudeQuota`,buildLoadingState:()=>({status:`loading`,windows:[]}),buildSuccessState:e=>({status:`success`,windows:e.windows,extraUsage:e.extraUsage,planType:e.planType})',
      'storeSetter:`setClaudeQuota`,buildLoadingState:()=>({status:`loading`,windows:[]}),buildSuccessState:e=>({status:`success`,windows:e.windows,extraUsage:e.extraUsage,planType:e.planType,localCache:e.localCache})'],
    ['o=e.windows??[],s=e.extraUsage??null,c=e.planType??null;return(0,V.jsxs)(V.Fragment,{children:[c&&',
      'o=e.windows??[],s=e.extraUsage??null,c=e.planType??null;return(0,V.jsxs)(V.Fragment,{children:[(e.localCache?.cached||e.localCache?.error)&&(0,V.jsx)(`div`,{className:t.quotaReset,role:`status`,children:globalThis.duckweedQuotaNote(e.localCache)}),c&&'],
    ['a(i(`auth_files.quota_refresh_success`,{name:t.name}),`success`)',
      'n.localCache?.cached||a(i(`auth_files.quota_refresh_success`,{name:t.name}),`success`)'],
    ['n(t(`auth_files.quota_refresh_success`,{name:r.name}),`success`)',
      'e.localCache?.cached||n(t(`auth_files.quota_refresh_success`,{name:r.name}),`success`)'],
  ];
  for (const [before] of replacements) {
    if (html.split(before).length !== 2) throw new Error('Management UI version differs from the tested quota patch. The file was left unchanged.');
  }
  for (const [before, after] of replacements) html = html.replace(before, after);
  const bridge = fs.readFileSync(path.join(__dirname, 'management-quota-bridge.js'), 'utf8');
  if (!html.includes('</head>')) throw new Error('Management UI is missing its head element.');
  const patched = autoQuota(panelEntry(html.replace('</head>', `${marker}\n<script>\n${bridge}\n</script>\n</head>`)));
  return shareClaudePlanReads(shareClaudeGrantReads(disableAntigravityProxy(patched)));
}
function patchManagementPanel(root) {
  const filename = path.join(root, 'static', 'management.html');
  if (!fs.existsSync(filename)) return false;
  const original = fs.readFileSync(filename, 'utf8');
  const saved = path.join(root, 'dashboard', 'management-custom.html');
  let patched;
  try { patched = patchHtml(original); }
  catch (error) {
    if (!fs.existsSync(saved)) throw error;
    const recovery = fs.readFileSync(saved, 'utf8');
    if (!recovery.includes('globalThis.duckweedLedger.render(')) throw error;
    patched = patchHtml(recovery);
  }
  // Keep the installed native React integrations when the proxy downloads another bundle.
  if (!patched.includes('globalThis.duckweedLedger.render(') && fs.existsSync(saved)) {
    const recovery = fs.readFileSync(saved, 'utf8');
    if (recovery.includes('globalThis.duckweedLedger.render(')) patched = patchHtml(recovery);
  }
  if (original === patched) return false;
  const backupDir = path.join(root, 'backups', 'quota-ui-' + new Date().toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(backupDir, { recursive: true });
  fs.copyFileSync(filename, path.join(backupDir, 'management.html'));
  const temporary = filename + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, patched);
  fs.renameSync(temporary, filename);
  if (patched.includes('globalThis.duckweedLedger.render(') && fs.existsSync(path.dirname(saved))) fs.writeFileSync(saved, patched);
  return true;
}
function watchManagementPanel(root) {
  const directory = path.join(root, 'static');
  if (!fs.existsSync(directory)) return;
  const apply = () => { try { patchManagementPanel(root); } catch (error) { console.error(error.message); } };
  apply();
  let timer;
  const watcher = fs.watch(directory, (event, filename) => {
    if (filename && String(filename) !== 'management.html') return;
    clearTimeout(timer);
    timer = setTimeout(apply, 500);
    timer.unref();
  });
  watcher.on('error', error => console.error(error.message));
  watcher.unref();
  return watcher;
}
module.exports = { patchHtml, patchManagementPanel, watchManagementPanel };
if (require.main === module) console.log(patchManagementPanel(require('./quota.cjs').root) ? 'Installed the Claude quota cache patch.' : 'Claude quota cache patch is already installed.');
