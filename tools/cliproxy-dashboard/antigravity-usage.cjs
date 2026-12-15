const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const interval = 5 * 60_000;
const filename = 'antigravity-usage.json';

// The official CLI owns sign-in and the entire Google request. Only retain its
// quota fields. A proxy auth file or a conversation is never proof of a login.
function parseUsage(result, now = Date.now()) {
  if (result?.status !== 'SUCCESS' || result.command?.name !== 'usage') return null;
  const groups = result.command.data?.groups;
  if (!Array.isArray(groups)) return null;
  const windows = [];
  const ids = new Set();
  for (const group of groups) {
    if (typeof group?.name !== 'string' || !Array.isArray(group.buckets)) continue;
    const label = group.name.replace(/\s+models?$/i, '').replace(/\s+and\s+/i, ' / ').trim();
    if (!label) continue;
    for (const bucket of group.buckets) {
      const fraction = bucket?.remaining_fraction;
      const id = bucket?.id;
      const hours = bucket?.window === 'weekly' ? 168 : bucket?.window === '5h' ? 5 : null;
      if (!hours || typeof id !== 'string' || !id || ids.has(id) ||
          !Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
      const reset = bucket.reset_time ? Date.parse(bucket.reset_time) : null;
      if (reset !== null && (!Number.isFinite(reset) || reset <= now)) continue;
      ids.add(id);
      windows.push({ id, group: label, label: label + (hours === 5 ? ' \u00b7 5 hours' : ' \u00b7 Weekly'),
        periodHours: hours, remainingPercent: fraction * 100, resetAt: reset === null ? null : new Date(reset).toISOString() });
    }
  }
  return windows.length ? { id: 'agy-cli', provider: 'antigravity', checkedAt: new Date(now).toISOString(), windows } : null;
}

async function readOfficialUsage() {
  const exe = process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : 'agy';
  const { stdout } = await promisify(execFile)(exe, ['usage', '--json'], {
    cwd: os.homedir(), windowsHide: true, timeout: 15_000, maxBuffer: 256 * 1024
  });
  return JSON.parse(stdout);
}

function monitor(root, read = readOfficialUsage) {
  const file = path.join(root, filename);
  let next = 0, running = null, current = null, failures = 0;
  function refresh() {
    if (running) return running;
    const startedAt = Date.now();
    if (startedAt < next) return Promise.resolve(current);
    running = (async () => {
      try { current = parseUsage(await read()); }
      catch { current = null; }
      // A failed or signed-out CLI must clear an earlier successful reading.
      failures = current ? 0 : Math.min(4, failures + 1);
      next = startedAt + Math.min(60 * 60_000, interval * 2 ** failures);
      const temp = file + '.' + process.pid + '.tmp';
      fs.writeFileSync(temp, JSON.stringify(current), { mode: 0o600 });
      fs.renameSync(temp, file);
      return current;
    })().finally(() => { running = null; });
    return running;
  }
  return { refresh, snapshot: () => current && Date.now() - Date.parse(current.checkedAt) < 2 * interval ? current : null };
}

module.exports = { parseUsage, monitor };
