//! Provider-reported usage limits for coding agents used in the selected range.
//!
//! A transcript total is not a quota. We only draw a meter when the provider
//! reports the current percentage and reset time, either through its official
//! OAuth usage endpoint or a snapshot persisted by the CLI. Agents with no
//! account limit source at all (multi-provider CLIs, local proxies, activity-only
//! tools) are omitted. Agents that can report but currently can't (missing
//! OAuth session, no recent snapshot) still get a card that says why.
//!
//! Each successful snapshot is also appended to a small local history so we
//! can estimate how long the remaining allowance lasts at the recent burn
//! rate. Every millisecond of that history is discounted by its age on an
//! exponential curve, so a session that just picked up (or just stopped) moves
//! the estimate quickly without the number jumping as samples cross a
//! threshold. All limit lengths use a five-minute half-life: the latest five,
//! ten and fifteen minutes carry about 50%, 75% and 87.5% of the weight.
//! Older history provides a diminishing baseline, even for weekly limits.
//!
//! While history is being collected, blend the recent rate with the window
//! average. Fifteen minutes of observations earn 95% of the estimate, including
//! unchanged readings: confirmed idle time must lower the pace, rather than
//! resurrecting an old average. Cached readings never count as idle evidence,
//! and observations older than fifteen minutes cannot support a live forecast.
//!
//! The result is reported two ways, because they answer different questions.
//! `per_hour` and `usage_hours_left` are per hour of *use*: keep working like
//! this and the allowance lasts this long. `runs_out_at` and
//! `projected_percent` are wall clock, and for windows longer than a day the
//! measured pace is deflated by the share of the day you actually spend
//! burning tokens — projecting a live pace across five days assumes you never
//! sleep. Every forecast says which basis it came from, and is measured
//! against the window's own reset: a limit that refills before it empties
//! never runs out at all.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const CLAUDE_USAGE_URL: &str = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_BETA: &str = "oauth-2025-04-20";
/// Claude Code's public OAuth client. Used only to refresh an already-stored
/// `refreshToken` from `~/.claude/.credentials.json` so quota meters work after
/// a Duckweed reinstall without opening Claude Code first.
const CLAUDE_OAUTH_CLIENT_ID: &str = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const CLAUDE_TOKEN_URLS: &[&str] = &[
    "https://console.anthropic.com/v1/oauth/token",
    "https://platform.claude.com/v1/oauth/token",
];
/// Refresh a little early so a scan mid-expiry still has a usable access token.
const CLAUDE_ACCESS_SKEW_MS: i64 = 60_000;

/// Burn rate lookback for a window of unknown length, and the floor for every
/// other window.
const MIN_LOOKBACK_MS: i64 = 60 * 60 * 1000;
/// Even a monthly limit reads the last day, not the last week: beyond this,
/// "recent" stops meaning anything.
const MAX_LOOKBACK_MS: i64 = 24 * 60 * 60 * 1000;
/// Recency must mean the same thing for hourly, weekly and monthly limits.
const BURN_HALF_LIFE_MS: f64 = 5.0 * 60.0 * 1000.0;
/// Recent evidence earns 63% trust after five minutes and 95% after fifteen.
const SHRINK_SPAN_MS: f64 = 5.0 * 60.0 * 1000.0;
/// A cached snapshot is not evidence of the current consumption rate.
const MAX_FORECAST_AGE_MS: i64 = 15 * 60 * 1000;
/// Providers report utilization in coarse steps. A rise no bigger than this
/// could be one rounding step rather than real burn, so it earns little trust.
const QUANTUM_PERCENT: f64 = 1.0;
/// Recent sample history needs this much observed time to establish a pace.
const MIN_EVIDENCE_MS: i64 = 5 * 60 * 1000;
/// A new window with meaningful usage can establish an initial pace sooner.
const MIN_EARLY_WINDOW_MS: i64 = 60 * 1000;
/// Preferred observation span for the window average. A shorter span needs
/// meaningful utilization so one rounded reporting step cannot set the pace.
const MIN_SPAN_MS: i64 = 15 * 60 * 1000;
/// Utilization drop of this many points counts as a window reset. Only used
/// when the provider gives no window length to cut on exactly.
const RESET_DROP: f64 = 5.0;
/// Keep samples long enough to cover the widest lookback twice over.
const HISTORY_RETENTION_MS: i64 = 48 * 60 * 60 * 1000;
/// Don't write a new sample for the same limit more often than this.
const MIN_SAMPLE_GAP_MS: i64 = 2 * 60 * 1000;
/// Remaining at or below this is treated as already exhausted.
const EXHAUSTED_REMAINING: f64 = 0.5;
/// Burn rates smaller than this (percent per hour) are noise / idle.
const MIN_BURN_PER_HOUR: f64 = 0.25;
/// Only windows longer than this get the wall clock deflated by duty cycle.
/// Inside a five-hour window you keep working, so the measured pace is the
/// pace; across a week you do not, and pretending otherwise is what makes a
/// weekly forecast say "gone by Tuesday 3am".
const DUTY_MIN_WINDOW_MS: i64 = 24 * 60 * 60 * 1000;
/// The dashboard fetches billing during startup, normally in under a second.
/// Keep the probe bounded so a broken or offline CLI cannot stall Usage.
const GROK_REFRESH_TIMEOUT: Duration = Duration::from_secs(3);
/// A live Codex account read normally answers in well under a second. Bound it
/// so a broken CLI cannot make the Usage page wait on an app-server forever.
const CODEX_RATE_LIMIT_TIMEOUT: Duration = Duration::from_secs(4);
/// App-server messages are one JSON value per line. Rate-limit responses are
/// small, and this keeps a bad child process from growing memory without bound.
const CODEX_RPC_MAX_LINE_BYTES: usize = 2 * 1024 * 1024;

/// How far back the burn rate reads for a limit with this window length.
fn lookback_ms(window_ms: Option<i64>) -> i64 {
    match window_ms {
        Some(window) => (window / 10).clamp(MIN_LOOKBACK_MS, MAX_LOOKBACK_MS),
        None => MIN_LOOKBACK_MS,
    }
}

/// How one limit is trending, and where that number came from.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct QuotaForecast {
    /// Utilization points consumed per hour of continued use.
    pub per_hour: f64,
    /// `recent` = measured from the sample history, `window` = average since
    /// this window opened (used before recent history is available), `blended` =
    /// both, when the recent measurement is too thin to stand alone.
    pub basis: String,
    /// How much of `per_hour` came from the live measurement, 0–1. Lets the UI
    /// hedge a figure that is still being established.
    pub confidence: f64,
    /// Hours of further use the remaining allowance buys at `per_hour`. This
    /// is the honest form of the answer for a long window, where a wall-clock
    /// date implies days of uninterrupted work.
    pub usage_hours_left: Option<f64>,
    /// Epoch ms when this limit would reach 100%, on the wall clock and after
    /// the duty-cycle correction. `Some(now)` when already exhausted; `None`
    /// when the pace would never empty it.
    pub runs_out_at: Option<i64>,
    /// Utilization projected for the moment the window resets. Lets the UI
    /// show how much of the bar is expected to be gone by then.
    pub projected_percent: Option<f64>,
    /// Share of the wall clock actually spent burning tokens, when that
    /// correction was applied. `None` for windows short enough not to need it.
    pub duty: Option<f64>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct QuotaLimit {
    pub id: String,
    pub label: String,
    /// Amount consumed, in `unit`.
    pub used: f64,
    /// The denominator when the provider supplies one.
    pub limit: Option<f64>,
    pub percent: f64,
    /// `percent`, `usd`, or another provider-native counter.
    pub unit: String,
    pub resets_at: Option<i64>,
    /// Length of the quota window, when the provider implies one. With
    /// `resets_at` this gives the elapsed time the average pace divides by.
    pub window_ms: Option<i64>,
    /// Filled in after the provider read; `None` when there is nothing to
    /// project from yet.
    pub forecast: Option<QuotaForecast>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Quota {
    pub agent: String,
    pub label: String,
    /// When the provider actually produced these numbers — the moment of the
    /// HTTP fetch, or the timestamp on the log line they were read from. A
    /// cached or re-read snapshot carries the original time, so repeating it
    /// cannot be mistaken for a fresh observation that the limit stood still.
    #[serde(default)]
    pub observed_at: Option<i64>,
    /// `reported` when the CLI persisted provider state, otherwise
    /// `unavailable`.
    pub source: String,
    /// Subscription tier, when the CLI records one.
    pub plan: Option<String>,
    /// Why an official limit cannot be displayed.
    pub message: Option<String>,
    pub limits: Vec<QuotaLimit>,
}

/// Build one card for every agent that both saw activity in the selected range
/// and has a real provider limit source. Agents with no account quota to read
/// (multi-provider CLIs, local proxies, activity-only tools) are omitted rather
/// than shown as permanent "unavailable" cards.
///
/// `duty` carries each agent's active share of the wall clock, measured from
/// the transcripts rather than from this history — the transcripts record
/// every session, including the ones where Duckweed was never open.
pub fn build(
    used_agents: &HashSet<&'static str>,
    home: &Path,
    history_path: &Path,
    latest_codex_session: Option<&Path>,
    duty: &HashMap<&'static str, f64>,
) -> Vec<Quota> {
    let now = Utc::now().timestamp_millis();
    let mut history = load_history(history_path);
    let mut quotas: Vec<Quota> = crate::usage::sources::AGENTS
        .iter()
        .filter(|agent| used_agents.contains(agent.id) && supports_quota_reporting(agent.id))
        .flat_map(|agent| {
            if agent.id == "claude" {
                if let Some(quotas) = claude_proxy_quotas(home) {
                    return quotas;
                }
            }
            vec![
                reported_for_with_codex_session(agent.id, home, latest_codex_session)
                    .unwrap_or_else(|| Quota {
                        agent: agent.id.to_string(),
                        label: agent.label.to_string(),
                        observed_at: None,
                        source: "unavailable".into(),
                        plan: None,
                        message: Some(unavailable_message(agent.id).into()),
                        limits: Vec::new(),
                    }),
            ]
        })
        .collect();

    // The signed-in CLI may have no transcripts in the selected usage range.
    if let Some(agy) = antigravity_quota(&proxy_home(home), now) {
        quotas.push(agy);
    }
    for quota in &mut quotas {
        if quota.source == "reported" && !quota.limits.is_empty() {
            let active = duty.get(quota.agent.as_str()).copied();
            apply_estimate(quota, &mut history, now, active);
        }
    }
    save_history(history_path, &history);
    quotas
}

/// Agents whose CLI (or OAuth session) can expose an account-wide limit. Everyone
/// else either multi-homes providers, proxies someone else's quota, or only logs
/// local activity — none of those produce a trustworthy remaining bar.
fn supports_quota_reporting(agent_id: &str) -> bool {
    matches!(agent_id, "claude" | "codex" | "grok")
}

fn unavailable_message(agent_id: &str) -> &'static str {
    match agent_id {
        "claude" => {
            "Claude usage could not be fetched from the local OAuth session. Sign in once with Claude Code (`claude` /login), then reopen Duckweed or refresh Usage."
        }
        "codex" => {
            "No usable Codex rate-limit snapshot found in recent sessions. Run Codex after signing in so it can write usage limits, then refresh Usage."
        }
        "grok" => {
            "No Grok credit snapshot found in recent logs. Run Grok after signing in so it can write usage limits, then refresh Usage."
        }
        _ => "This agent does not persist provider-reported account limits locally.",
    }
}

// ---------------------------------------------------------------- history / ETA

#[derive(Clone, Serialize, Deserialize)]
struct QuotaSample {
    at: i64,
    agent: String,
    limit_id: String,
    percent: f64,
}

#[derive(Default, Serialize, Deserialize)]
struct QuotaHistory {
    samples: Vec<QuotaSample>,
}

fn load_history(path: &Path) -> QuotaHistory {
    let Ok(bytes) = std::fs::read(path) else {
        return QuotaHistory::default();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn save_history(path: &Path, history: &QuotaHistory) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(bytes) = serde_json::to_vec(history) {
        let _ = std::fs::write(path, bytes);
    }
}

/// Record the latest reading, then give every limit its own forecast.
fn apply_estimate(quota: &mut Quota, history: &mut QuotaHistory, now: i64, duty: Option<f64>) {
    record_samples(quota, history, now);
    let agent = quota.agent.clone();
    let observed_at = quota.observed_at.unwrap_or(now);
    for limit in &mut quota.limits {
        if quota.agent == "claude" && quota.message.is_some() {
            limit.forecast = None;
            continue;
        }
        limit.forecast = forecast_for(&agent, observed_at, limit, history, now, duty);
    }
}

fn record_samples(quota: &Quota, history: &mut QuotaHistory, now: i64) {
    history.samples.retain(|sample| {
        now - sample.at <= HISTORY_RETENTION_MS
            // Codex previously reused `primary` and `secondary` for whichever
            // pool happened to write the newest rollout. Those samples can mix
            // the default and Spark limits and must never feed a forecast.
            && !(sample.agent == "codex"
                && matches!(sample.limit_id.as_str(), "primary" | "secondary"))
    });

    let observed_at = quota.observed_at.unwrap_or(now).min(now);
    for limit in &quota.limits {
        if let Some(last) = history
            .samples
            .iter()
            .rev()
            .find(|sample| sample.agent == quota.agent && sample.limit_id == limit.id)
        {
            // The same observation read twice — from a cached fetch, or from a
            // log line that has not been rewritten since the last scan — says
            // nothing new. Storing it under the current clock would invent a
            // flat stretch the provider never reported, and a fake plateau in
            // the newest, heaviest-weighted minutes reads as "idle" during an
            // active session.
            if observed_at <= last.at {
                continue;
            }
            if observed_at - last.at < MIN_SAMPLE_GAP_MS
                && (last.percent - limit.percent).abs() < 0.05
            {
                continue;
            }
        }
        history.samples.push(QuotaSample {
            at: observed_at,
            agent: quota.agent.clone(),
            limit_id: limit.id.clone(),
            percent: limit.percent,
        });
    }
}

/// What happens to one limit next: how much use is left in it, when it would
/// empty, and where it lands by the time its window resets.
///
/// Recent observations dominate after fifteen minutes, whether consumption
/// speeds up, slows down or stops. The window average anchors the estimate
/// only while the recent observation history is still being established.
///
/// The blended pace is per hour of *use*. That is the number the remaining
/// allowance is divided by, because "how much more work does this buy" is a
/// question about work, not about the calendar. Only the wall-clock outputs
/// pay the duty-cycle correction, and only for windows long enough for the
/// difference to exist.
fn forecast_for(
    agent: &str,
    observed_at: i64,
    limit: &QuotaLimit,
    history: &QuotaHistory,
    now: i64,
    duty: Option<f64>,
) -> Option<QuotaForecast> {
    if now.saturating_sub(observed_at) > MAX_FORECAST_AGE_MS {
        return None;
    }
    let remaining = (100.0 - limit.percent).max(0.0);
    if remaining <= EXHAUSTED_REMAINING {
        return Some(QuotaForecast {
            per_hour: 0.0,
            basis: "exhausted".into(),
            confidence: 1.0,
            usage_hours_left: Some(0.0),
            runs_out_at: Some(now),
            projected_percent: Some(100.0),
            duty: None,
        });
    }

    let recent = recent_burn(agent, observed_at, limit, history, now);
    let average = window_average_per_hour(limit, now);
    let (per_hour, confidence) = match (&recent, average) {
        (Some(recent), Some(average)) => (
            recent.confidence * recent.per_hour + (1.0 - recent.confidence) * average,
            recent.confidence,
        ),
        (Some(recent), None) => (recent.per_hour, recent.confidence),
        (None, Some(average)) => (average, 0.0),
        (None, None) => return None,
    };
    if per_hour < MIN_BURN_PER_HOUR {
        return None;
    }
    // Retain the source metadata while recent observations take over.
    let basis = if average.is_none() || confidence >= 0.7 {
        "recent"
    } else if confidence <= 0.1 {
        "window"
    } else {
        "blended"
    };

    // A pace measured while working is a pace per hour of work. Deflate it to
    // the wall clock in proportion to how much of the estimate came from that
    // live measurement — the window average already spans idle time and must
    // not be discounted for it twice.
    let duty = duty.filter(|_| {
        limit
            .window_ms
            .is_some_and(|window| window > DUTY_MIN_WINDOW_MS)
    });
    let wall_per_hour = per_hour * duty.map_or(1.0, |duty| confidence * duty + (1.0 - confidence));

    let usage_hours_left = Some(remaining / per_hour);
    let runs_out_at = (wall_per_hour >= MIN_BURN_PER_HOUR).then(|| {
        let eta_ms = (remaining / wall_per_hour * 3_600_000.0).ceil() as i64;
        now.saturating_add(eta_ms.max(0))
    });
    let projected_percent = limit.resets_at.map(|resets| {
        let hours = (resets - now).max(0) as f64 / 3_600_000.0;
        limit.percent + wall_per_hour * hours
    });

    Some(QuotaForecast {
        per_hour,
        basis: basis.into(),
        confidence,
        usage_hours_left,
        runs_out_at,
        projected_percent,
        duty,
    })
}

/// Points-per-hour averaged over the part of the window already elapsed.
///
/// Needs both ends of the window: `resets_at` says when it closes and
/// `window_ms` how long it runs, so the difference is how long the recorded
/// utilization took to accumulate.
fn window_average_per_hour(limit: &QuotaLimit, now: i64) -> Option<f64> {
    if limit.percent <= 0.0 {
        return None;
    }
    let elapsed = limit.window_ms? - (limit.resets_at? - now);
    if elapsed <= MIN_EARLY_WINDOW_MS || (elapsed < MIN_SPAN_MS && limit.percent <= QUANTUM_PERCENT)
    {
        // A single rounded reporting step is too little to extrapolate, but
        // substantial usage after a reset need not wait five minutes before
        // the pace and remaining time can be shown.
        return None;
    }
    let per_hour = limit.percent / (elapsed as f64 / 3_600_000.0);
    (per_hour >= MIN_BURN_PER_HOUR).then_some(per_hour)
}

/// A burn rate measured from the sample history, with how much it is worth.
struct RecentBurn {
    /// Utilization points per hour.
    per_hour: f64,
    /// 0 to 1. Rises with observed time, including confirmed flat readings.
    confidence: f64,
}

/// Age-discounted percent-per-hour burn over this limit's lookback, ignoring
/// anything from before the current window opened.
///
/// Every gap between consecutive samples is one observed rate. Instead of
/// averaging them by duration alone, each millisecond is discounted by how old
/// it is on an exponential curve, so a lookback that was idle until ten minutes
/// ago reports the pace of those ten minutes rather than a sixth of it. The
/// curve is smooth on purpose: banded weights make the displayed pace jump when
/// a sample crosses a boundary, with nothing having happened.
fn recent_burn(
    agent: &str,
    observed_at: i64,
    limit: &QuotaLimit,
    history: &QuotaHistory,
    now: i64,
) -> Option<RecentBurn> {
    let lookback = lookback_ms(limit.window_ms);
    let horizon = now - lookback;
    // When the provider gives both ends of the window we know exactly when it
    // opened, so the reset cut is exact rather than a guess at how big a fall
    // counts. A limit that reset from 3% never drops far enough to be noticed
    // by the heuristic.
    let window_start = match (limit.resets_at, limit.window_ms) {
        (Some(resets), Some(window)) => Some(resets - window),
        _ => None,
    };

    let mut series: Vec<(i64, f64)> = history
        .samples
        .iter()
        .filter(|sample| {
            sample.agent == agent
                && sample.limit_id == limit.id
                && sample.at <= now
                // One extra lookback of anchor, so a gap straddling the
                // horizon still contributes the part that falls inside it.
                && now - sample.at <= 2 * lookback
                && window_start.map_or(true, |start| sample.at >= start)
        })
        .map(|sample| (sample.at, sample.percent))
        .collect();

    // Always include the live reading so a just-fetched snapshot participates,
    // stamped when the provider produced it rather than when we asked.
    series.push((observed_at.min(now), limit.percent));
    series.sort_by_key(|(at, _)| *at);
    series.dedup_by(|a, b| a.0 == b.0);

    if window_start.is_none() {
        // Without a known window, fall back to reading a sharp fall as a reset.
        let mut start = 0;
        for i in 1..series.len() {
            if series[i - 1].1 - series[i].1 >= RESET_DROP {
                start = i;
            }
        }
        series.drain(..start);
    }
    if series.len() < 2 {
        return None;
    }

    let tau = BURN_HALF_LIFE_MS / std::f64::consts::LN_2;
    let mut weighted_delta = 0.0;
    let mut weighted_span = 0.0;
    let mut covered = 0i64;
    for pair in series.windows(2) {
        let ((from_at, from_percent), (to_at, to_percent)) = (pair[0], pair[1]);
        let full_span = to_at - from_at;
        if full_span <= 0 {
            continue;
        }
        // Consumption is spread evenly over the gap, so a slice of it carries
        // the matching slice of the delta.
        let rate = (to_percent - from_percent).max(0.0) / full_span as f64;
        // Clip to the lookback; a gap reaching further back only counts the
        // part of it that falls inside.
        let from_at = from_at.max(horizon);
        if to_at <= from_at {
            continue;
        }
        covered += to_at - from_at;
        let weight = age_weight(from_at, to_at, now, tau);
        weighted_delta += rate * weight;
        weighted_span += weight;
    }

    if covered < MIN_EVIDENCE_MS || weighted_span <= 0.0 {
        return None;
    }

    let per_hour = weighted_delta / weighted_span * 3_600_000.0;
    // Flat provider readings are evidence too. Confidence based on positive
    // deltas would hand control back to the old average whenever usage stops.
    // Integrating over time (with a five-minute evidence floor) also prevents
    // polling frequency from amplifying rounded percentage updates.
    let confidence = 1.0 - (-(covered as f64) / SHRINK_SPAN_MS).exp();
    Some(RecentBurn {
        per_hour: if per_hour < MIN_BURN_PER_HOUR {
            0.0
        } else {
            per_hour
        },
        confidence: confidence.clamp(0.0, 1.0),
    })
}

/// `∫ exp(-(now - t)/τ) dt` over `[from, to]` — what a slice of time is worth
/// once its age is discounted.
fn age_weight(from: i64, to: i64, now: i64, tau: f64) -> f64 {
    let from_age = (now - from) as f64;
    let to_age = (now - to) as f64;
    tau * ((-to_age / tau).exp() - (-from_age / tau).exp())
}

/// Pull the provider's own rate-limit state for CLIs that persist it.
#[cfg(test)]
fn reported_for(agent_id: &str, home: &Path) -> Option<Quota> {
    reported_for_with_codex_session(agent_id, home, None)
}

fn reported_for_with_codex_session(
    agent_id: &str,
    home: &Path,
    latest_codex_session: Option<&Path>,
) -> Option<Quota> {
    match agent_id {
        "claude" => claude_quota(home),
        "codex" => codex_quota(home, latest_codex_session),
        "grok" => {
            refresh_grok_credit_snapshot(home);
            grok_quota(home)
        }
        _ => None,
    }
}

struct ClaudeAccess {
    access_token: String,
    subscription_type: Option<String>,
}

const CLAUDE_POLL_MS: i64 = 10 * 60_000;
const CLAUDE_MAX_BACKOFF_MS: i64 = 60 * 60_000;

#[derive(Default, Serialize, Deserialize)]
struct ClaudePoll {
    quota: Option<Quota>,
    retry_at: i64,
    failures: u32,
    #[serde(default)]
    error: Option<String>,
}

impl ClaudePoll {
    fn read(
        &mut self,
        now: i64,
        fetch: impl FnOnce() -> Result<Quota, ClaudeFetchError>,
    ) -> Option<Quota> {
        if now < self.retry_at {
            return self.display(now);
        }
        let delay = match fetch() {
            Ok(quota) => {
                self.failures = 0;
                self.error = None;
                self.quota = Some(quota);
                CLAUDE_POLL_MS
            }
            Err(error) => {
                self.failures = self.failures.saturating_add(1);
                self.error = Some(error.message);
                // Preserve the observation timestamp and last provider values.
                // A failed refresh says nothing about current consumption.
                if self.quota.is_none() {
                    self.quota = Some(claude_unavailable(
                        self.error
                            .as_deref()
                            .unwrap_or("Claude usage is unavailable."),
                    ));
                }
                let backoff = (CLAUDE_POLL_MS * (1_i64 << (self.failures - 1).min(3)))
                    .min(CLAUDE_MAX_BACKOFF_MS);
                backoff.max(error.retry_after_ms)
            }
        };
        self.retry_at = now.saturating_add(delay);
        self.display(now)
    }

    fn display(&self, now: i64) -> Option<Quota> {
        let mut quota = self.quota.clone().or_else(|| {
            (self.retry_at > now).then(|| {
                claude_unavailable(&format!(
                    "Claude usage has not been loaded yet. Next retry: {}.",
                    claude_time(self.retry_at)
                ))
            })
        })?;
        if quota.source == "reported" {
            if self.error.is_some() || quota.observed_at.is_some_and(|at| now - at > 60_000) {
                quota.message = Some(claude_cache_note(
                    quota.observed_at,
                    self.error.as_deref(),
                    Some(self.retry_at),
                ));
            }
        } else if let Some(error) = &self.error {
            quota.message = Some(format!(
                "{error} Next retry: {}.",
                claude_time(self.retry_at)
            ));
        }
        if quota.source == "reported"
            && quota
                .limits
                .iter()
                .any(|limit| limit.resets_at.is_some_and(|at| at <= now))
        {
            let note = quota
                .message
                .get_or_insert_with(|| claude_cache_note(quota.observed_at, None, None));
            note.push_str(" A reported window has reset; its current balance is awaiting refresh.");
        }
        Some(quota)
    }
}

struct ClaudeFetchError {
    message: String,
    retry_after_ms: i64,
}

impl ClaudeFetchError {
    fn new(message: &str) -> Self {
        Self {
            message: message.into(),
            retry_after_ms: 0,
        }
    }
}

static CLAUDE_POLLS: OnceLock<Mutex<HashMap<PathBuf, ClaudePoll>>> = OnceLock::new();
static TLS_PROVIDER: OnceLock<()> = OnceLock::new();
/// Serialise credential refresh: Claude rotates refresh tokens, so two scans
/// racing with the same token would leave only one of them valid.
static CLAUDE_CREDENTIALS_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

/// Fetch Claude's own `/usage` data with the OAuth session created by Claude
/// Code. Tokens never leave this function except as a Bearer header sent to
/// `api.anthropic.com`, and are never logged or copied into Duckweed's index.
///
/// When the stored access token has expired, the local refresh token is used
/// once to mint a new one and write it back to Claude Code's credentials file.
/// That is what makes quota meters work after a Duckweed reinstall without
/// opening Claude Code first — the user already signed in there.
fn claude_quota(home: &Path) -> Option<Quota> {
    // Share the provider cooldown across all dashboard ranges and callers.
    // Hold the lock through the request to coalesce concurrent scans as well.
    let mut polls = CLAUDE_POLLS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .ok()?;
    let cache = claude_cache_path(home);
    let poll = polls.entry(cache.clone()).or_default();
    let result = claude_cached_read(&cache, poll, Utc::now().timestamp_millis(), || {
        fetch_claude_quota(home)
    });
    // A successful OAuth refresh rotates the credential fingerprint. Carry
    // the same cooldown across that rotation rather than immediately polling.
    let refreshed_cache = claude_cache_path(home);
    if refreshed_cache != cache {
        if let Ok(bytes) = serde_json::to_vec(poll) {
            let _ = write_atomically(&refreshed_cache, &bytes);
        }
    }
    result
}

fn claude_unavailable(message: &str) -> Quota {
    Quota {
        agent: "claude".into(),
        label: "Claude Code".into(),
        observed_at: None,
        source: "unavailable".into(),
        plan: None,
        message: Some(message.into()),
        limits: Vec::new(),
    }
}

fn claude_time(at: i64) -> String {
    DateTime::from_timestamp_millis(at)
        .map(|date| {
            date.with_timezone(&chrono::Local)
                .format("%b %d, %H:%M")
                .to_string()
        })
        .unwrap_or_else(|| "unknown".into())
}

fn claude_cache_note(at: Option<i64>, error: Option<&str>, retry: Option<i64>) -> String {
    let mut note = format!(
        "Cached usage from {}.",
        at.map(claude_time).unwrap_or_else(|| "unknown".into())
    );
    if let Some(error) = error {
        note.push_str(&format!(" {error}"));
        if let Some(retry) = retry {
            note.push_str(&format!(" Next retry: {}.", claude_time(retry)));
        }
    }
    note
}

fn claude_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn claude_hash(value: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

fn claude_cache_path(home: &Path) -> PathBuf {
    // Include the credential fingerprint so switching OAuth accounts cannot
    // reuse another account's balance or cooldown. No token is persisted.
    let credentials = claude_json(&home.join(".claude/.credentials.json"));
    let token = credentials
        .as_ref()
        .and_then(|value| {
            value
                .pointer("/claudeAiOauth/refreshToken")
                .or_else(|| value.pointer("/claudeAiOauth/accessToken"))
        })
        .and_then(Value::as_str)
        .unwrap_or("signed-out");
    home.join(".cache/duckweed")
        .join(format!("claude-quota-{}.json", claude_hash(token)))
}

struct ClaudeCacheLock {
    path: PathBuf,
    _file: std::fs::File,
}
impl Drop for ClaudeCacheLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn claude_cached_read(
    path: &Path,
    poll: &mut ClaudePoll,
    now: i64,
    fetch: impl FnOnce() -> Result<Quota, ClaudeFetchError>,
) -> Option<Quota> {
    if let Some(saved) = std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<ClaudePoll>(&bytes).ok())
    {
        *poll = saved;
    }
    if now < poll.retry_at {
        return poll.display(now);
    }
    let Some(parent) = path.parent() else {
        return poll.display(now);
    };
    if std::fs::create_dir_all(parent).is_err() {
        return Some(claude_unavailable(
            "Claude usage cache cannot be written. Check folder permissions before retrying.",
        ));
    }
    let lock_path = path.with_extension("lock");
    let open_lock = || {
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock_path)
    };
    let file =
        match open_lock() {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let expired = std::fs::metadata(&lock_path)
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|at| at.elapsed().ok())
                    .is_some_and(|age| age > Duration::from_secs(120));
                if !expired {
                    return poll.display(now).or_else(|| {
                        Some(claude_unavailable(
                            "Claude usage is being updated by another Duckweed instance.",
                        ))
                    });
                }
                let _ = std::fs::remove_file(&lock_path);
                match open_lock() {
                    Ok(file) => file,
                    Err(_) => return poll.display(now),
                }
            }
            Err(_) => return Some(claude_unavailable(
                "Claude usage cache cannot be locked. Check folder permissions before retrying.",
            )),
        };
    let _lock = ClaudeCacheLock {
        path: lock_path,
        _file: file,
    };
    // A second process may have finished between the first read and our lock.
    if let Some(saved) = std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<ClaudePoll>(&bytes).ok())
    {
        *poll = saved;
    }
    if now < poll.retry_at {
        return poll.display(now);
    }
    // Persist a lease before networking so a crash cannot bypass the cooldown.
    poll.retry_at = now.saturating_add(CLAUDE_POLL_MS);
    if serde_json::to_vec(poll)
        .ok()
        .and_then(|bytes| write_atomically(path, &bytes).ok())
        .is_none()
    {
        return Some(claude_unavailable(
            "Claude usage cache cannot be saved. Check folder permissions before retrying.",
        ));
    }
    poll.retry_at = now;
    let result = poll.read(now, fetch);
    if let Ok(bytes) = serde_json::to_vec(poll) {
        let _ = write_atomically(path, &bytes);
    }
    result
}

fn proxy_home(home: &Path) -> PathBuf {
    std::env::var_os("CLIPROXY_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".cli-proxy-api"))
}

/// Only the monitor's sanitized "agy usage --json" result can supply these
/// limits. A proxy OAuth file may belong to a different or signed-out account.
fn antigravity_quota(root: &Path, now: i64) -> Option<Quota> {
    let data = claude_json(&root.join("antigravity-usage.json"))?;
    let observed = parse_rfc3339_ms(data.get("checkedAt")?.as_str()?)?;
    if data["id"] != "agy-cli"
        || data["provider"] != "antigravity"
        || !(0..600_000).contains(&now.saturating_sub(observed))
    {
        return None;
    }
    let mut limits = Vec::new();
    for window in data.get("windows")?.as_array()? {
        let remaining = window.get("remainingPercent")?.as_f64()?;
        let hours = window.get("periodHours")?.as_i64()?;
        let resets_at = match window.get("resetAt") {
            None | Some(Value::Null) => None,
            Some(value) => Some(parse_rfc3339_ms(value.as_str()?)?),
        };
        if !(0.0..=100.0).contains(&remaining)
            || !matches!(hours, 5 | 168)
            || resets_at.is_some_and(|at| at <= now)
        {
            continue;
        }
        limits.push(QuotaLimit {
            id: window.get("id")?.as_str()?.to_string(),
            label: window.get("label")?.as_str()?.to_string(),
            used: 100.0 - remaining,
            limit: Some(100.0),
            percent: 100.0 - remaining,
            unit: "percent".into(),
            resets_at,
            window_ms: Some(hours * 3_600_000),
            forecast: None,
        });
    }
    (!limits.is_empty()).then(|| Quota {
        agent: "antigravity".into(),
        label: "Antigravity CLI".into(),
        observed_at: Some(observed),
        source: "reported".into(),
        plan: None,
        message: None,
        limits,
    })
}

/// Read the same snapshots that the local CLIProxy monitor serves. The monitor
/// alone owns upstream polling, including Retry-After and exponential backoff.
/// A proxy account is not necessarily Claude Code's own local OAuth account.
fn claude_proxy_quotas(home: &Path) -> Option<Vec<Quota>> {
    let settings = claude_json(&home.join(".claude/settings.json"));
    let base = std::env::var("ANTHROPIC_BASE_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            settings
                .as_ref()?
                .pointer("/env/ANTHROPIC_BASE_URL")?
                .as_str()
                .map(str::to_string)
        })?;
    claude_proxy_quotas_at(home, &base, Utc::now().timestamp_millis())
}

fn claude_proxy_quotas_at(home: &Path, base: &str, now: i64) -> Option<Vec<Quota>> {
    let url = reqwest::Url::parse(base).ok();
    if url
        .as_ref()
        .is_some_and(|url| url.host_str() == Some("api.anthropic.com"))
    {
        return None;
    }
    let local = url.as_ref().is_some_and(|url| {
        matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
            && url.port_or_known_default() == Some(8317)
    });
    if !local {
        return Some(vec![claude_unavailable("Claude uses a custom API endpoint. This endpoint does not expose a local account quota cache.")]);
    }
    let root = proxy_home(home);
    let state = claude_json(&root.join("priority-status.json"));
    let accounts = state
        .as_ref()
        .and_then(|s| s.get("accounts"))
        .and_then(Value::as_array);
    let mut quotas = Vec::new();
    for account in accounts.into_iter().flatten().filter(|a| {
        a.get("provider").and_then(Value::as_str) == Some("claude")
            && a.get("disabled").and_then(Value::as_bool) != Some(true)
            && a.get("reauthRequired").and_then(Value::as_bool) != Some(true)
            && a.get("available").is_none_or(|value| value == true)
    }) {
        let Some(name) = account.get("name").and_then(Value::as_str) else {
            continue;
        };
        // Confirm the account still exists and is enabled; old snapshot files
        // must not resurrect a removed or paused credential.
        if Path::new(name).file_name().and_then(|v| v.to_str()) != Some(name) {
            continue;
        }
        let Some(auth) = claude_json(&root.join("auth").join(name)) else {
            continue;
        };
        if auth.get("disabled").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let identity = account.get("id").and_then(Value::as_str).unwrap_or(name);
        let title = account
            .get("label")
            .or_else(|| account.get("email"))
            .and_then(Value::as_str)
            .unwrap_or(name);
        let observed = account
            .get("checkedAt")
            .and_then(Value::as_str)
            .and_then(parse_rfc3339_ms);
        let mut payload = account.get("usage").cloned().unwrap_or_else(|| json!({}));
        if let Some(windows) = account.get("windows").and_then(Value::as_array) {
            for window in windows {
                let Some(id) = window.get("id").and_then(Value::as_str) else {
                    continue;
                };
                if payload.get(id).is_some() {
                    continue;
                }
                if let Some(remaining) = window.get("remainingPercent").and_then(Value::as_f64) {
                    payload[id] = json!({"utilization": 100.0 - remaining, "resets_at": window.get("resetAt")});
                }
            }
        }
        let plan = account
            .get("plan")
            .and_then(Value::as_str)
            .map(str::to_string);
        let mut quota = observed.and_then(|at| claude_quota_from_payload(&payload, plan, at))
            .unwrap_or_else(|| claude_unavailable("CLIProxy has not reported this account's usage yet. Run cliproxy start to update the cache."));
        quota.label = format!("Claude Code (CLIProxy: {title})");
        for limit in &mut quota.limits {
            limit.id = format!("proxy-{}-{}", claude_hash(identity), limit.id);
        }
        if quota.source == "reported" {
            let error = account.get("error").and_then(Value::as_str);
            let retry = account
                .get("retryAt")
                .and_then(Value::as_str)
                .and_then(parse_rfc3339_ms);
            quota.message = Some(claude_cache_note(observed, error, retry));
            if observed.is_some_and(|at| now.saturating_sub(at) >= CLAUDE_POLL_MS) {
                quota
                    .message
                    .as_mut()
                    .unwrap()
                    .push_str(" The local monitor will refresh when its cooldown allows.");
            }
        } else if let Some(error) = account.get("error").and_then(Value::as_str) {
            quota.message = Some(claude_cache_note(
                observed,
                Some(error),
                account
                    .get("retryAt")
                    .and_then(Value::as_str)
                    .and_then(parse_rfc3339_ms),
            ));
        }
        if quota.source == "reported"
            && quota
                .limits
                .iter()
                .any(|limit| limit.resets_at.is_some_and(|at| at <= now))
        {
            quota
                .message
                .as_mut()
                .unwrap()
                .push_str(" A reported window has reset; its current balance is awaiting refresh.");
        }
        if quota
            .limits
            .iter()
            .any(|limit| limit.percent < 100.0 && limit.resets_at.is_none_or(|at| at > now))
        {
            quotas.push(quota);
        }
    }
    if quotas.is_empty() && accounts.is_none() {
        quotas.push(claude_unavailable("Claude uses CLIProxy, but no enabled Claude account quota is cached. Run cliproxy start and sign in to Claude in the proxy manager."));
    }
    Some(quotas)
}

fn fetch_claude_quota(home: &Path) -> Result<Quota, ClaudeFetchError> {
    let access = claude_access(home)
        .filter(|access| !access.access_token.trim().is_empty())
        .ok_or_else(|| ClaudeFetchError::new(unavailable_message("claude")))?;
    let network_error = || {
        ClaudeFetchError::new(
        "Claude usage could not be updated. Check your connection; Duckweed will retry automatically.")
    };
    let client = claude_http_client().ok_or_else(network_error)?;
    let response = client
        .get(CLAUDE_USAGE_URL)
        .bearer_auth(&access.access_token)
        .header("anthropic-beta", CLAUDE_BETA)
        .header("accept", "application/json")
        .send()
        .map_err(|_| network_error())?;
    if !response.status().is_success() {
        let message = match response.status().as_u16() {
            429 => "Claude usage updates are temporarily rate limited by Anthropic. Duckweed will retry automatically.",
            401 | 403 => "Claude usage authorization failed. Sign in again with Claude Code, then refresh Usage.",
            _ => "Anthropic could not return current Claude usage. Duckweed will retry automatically.",
        };
        let retry_after_ms = response
            .headers()
            .get("retry-after")
            .and_then(|value| value.to_str().ok())
            .map(|value| claude_retry_after_ms(value, Utc::now().timestamp_millis()))
            .unwrap_or(0);
        return Err(ClaudeFetchError {
            message: message.into(),
            retry_after_ms,
        });
    }
    let payload: Value = response.json().map_err(|_| network_error())?;
    claude_quota_from_payload(
        &payload,
        access.subscription_type,
        Utc::now().timestamp_millis(),
    )
    .ok_or_else(|| {
        ClaudeFetchError::new(
            "Anthropic returned no usable Claude usage limits. Duckweed will retry automatically.",
        )
    })
}

fn claude_retry_after_ms(value: &str, now: i64) -> i64 {
    value
        .parse::<i64>()
        .ok()
        .map(|seconds| seconds.saturating_mul(1000))
        .or_else(|| {
            DateTime::parse_from_rfc2822(value)
                .ok()
                .map(|date| date.timestamp_millis().saturating_sub(now))
        })
        .unwrap_or(0)
        .max(0)
}

fn claude_http_client() -> Option<reqwest::blocking::Client> {
    TLS_PROVIDER.get_or_init(|| {
        // The updater uses reqwest with provider-neutral rustls. Install Ring
        // once for the blocking client as well; an already installed provider
        // is a valid outcome.
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(8))
        .user_agent("duckweed/0.1 usage-dashboard")
        .build()
        .ok()
}

/// A usable Claude Code access token, refreshing the stored OAuth session first
/// when the current one is about to expire.
fn claude_access(home: &Path) -> Option<ClaudeAccess> {
    let path = home.join(".claude/.credentials.json");
    let lock = CLAUDE_CREDENTIALS_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().ok()?;

    let bytes = std::fs::read(&path).ok()?;
    let mut root: Value = serde_json::from_slice(&bytes).ok()?;
    let oauth = root.get_mut("claudeAiOauth")?.as_object_mut()?;

    let subscription_type = oauth
        .get("subscriptionType")
        .and_then(Value::as_str)
        .map(str::to_string);
    let access_token = oauth
        .get("accessToken")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let expires_at = oauth
        .get("expiresAt")
        .and_then(|value| value.as_i64().or_else(|| value.as_f64().map(|n| n as i64)))
        .unwrap_or(0);
    let now = Utc::now().timestamp_millis();
    if !access_token.trim().is_empty() && epoch_ms(expires_at) > now + CLAUDE_ACCESS_SKEW_MS {
        return Some(ClaudeAccess {
            access_token,
            subscription_type,
        });
    }

    let refresh_token = oauth
        .get("refreshToken")
        .and_then(Value::as_str)
        .filter(|token| !token.trim().is_empty())?
        .to_string();
    let refreshed = refresh_claude_oauth(&refresh_token)?;
    let new_access = refreshed
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|token| !token.trim().is_empty())?
        .to_string();
    let new_refresh = refreshed
        .get("refresh_token")
        .and_then(Value::as_str)
        .filter(|token| !token.trim().is_empty())
        .map(str::to_string)
        .unwrap_or(refresh_token);
    let expires_in = refreshed
        .get("expires_in")
        .and_then(|value| value.as_i64().or_else(|| value.as_f64().map(|n| n as i64)))
        .unwrap_or(3_600)
        .max(60);
    let new_expires_at = now.saturating_add(expires_in.saturating_mul(1_000));

    oauth.insert("accessToken".into(), Value::String(new_access.clone()));
    oauth.insert("refreshToken".into(), Value::String(new_refresh));
    oauth.insert("expiresAt".into(), Value::from(new_expires_at));
    // Write the whole file, not just the OAuth block — Claude Code keeps other
    // top-level keys here and must keep finding them after a Duckweed refresh.
    let bytes = serde_json::to_vec_pretty(&root).ok()?;
    write_atomically(&path, &bytes).ok()?;

    Some(ClaudeAccess {
        access_token: new_access,
        subscription_type,
    })
}

fn write_atomically(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("credentials path has no parent"))?;
    std::fs::create_dir_all(parent)?;

    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("credentials");
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let temporary = parent.join(format!(
        ".{file_name}.duckweed-{}-{nonce}.tmp",
        std::process::id()
    ));

    let result = (|| {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        replace_file(&temporary, path)?;
        #[cfg(unix)]
        std::fs::File::open(parent)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

#[cfg(not(windows))]
fn replace_file(temporary: &Path, target: &Path) -> std::io::Result<()> {
    std::fs::rename(temporary, target)
}

#[cfg(windows)]
fn replace_file(temporary: &Path, target: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::ReplaceFileW;

    let target_wide: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
    let temporary_wide: Vec<u16> = temporary.as_os_str().encode_wide().chain(Some(0)).collect();
    if !target.exists() {
        return std::fs::rename(temporary, target);
    }
    let replaced = unsafe {
        ReplaceFileW(
            target_wide.as_ptr(),
            temporary_wide.as_ptr(),
            std::ptr::null(),
            0,
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    if replaced == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// Exchange Claude Code's refresh token for a fresh access token.
fn refresh_claude_oauth(refresh_token: &str) -> Option<Value> {
    let client = claude_http_client()?;
    let body = serde_json::json!({
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
        "client_id": CLAUDE_OAUTH_CLIENT_ID,
    });
    for url in CLAUDE_TOKEN_URLS {
        let Ok(response) = client
            .post(*url)
            .header("content-type", "application/json")
            .header("accept", "application/json")
            .json(&body)
            .send()
        else {
            continue;
        };
        if !response.status().is_success() {
            continue;
        }
        if let Ok(payload) = response.json::<Value>() {
            if payload
                .get("access_token")
                .and_then(Value::as_str)
                .is_some()
            {
                return Some(payload);
            }
        }
    }
    None
}

fn epoch_ms(value: i64) -> i64 {
    if value < 10_000_000_000 {
        value.saturating_mul(1000)
    } else {
        value
    }
}

fn claude_quota_from_payload(
    payload: &Value,
    plan: Option<String>,
    fetched_at: i64,
) -> Option<Quota> {
    const FIVE_HOUR: i64 = 5 * 60 * 60 * 1000;
    const SEVEN_DAY: i64 = 7 * 24 * 60 * 60 * 1000;

    let mut limits = Vec::new();
    for (key, id, label, window) in [
        ("five_hour", "five-hour", "5-hour limit", Some(FIVE_HOUR)),
        ("seven_day", "seven-day", "7-day limit", Some(SEVEN_DAY)),
        (
            "seven_day_fable",
            "seven-day-fable",
            "7-day Opus",
            Some(SEVEN_DAY),
        ),
        (
            "seven_day_oauth_apps",
            "seven-day-oauth-apps",
            "7-day OAuth apps",
            Some(SEVEN_DAY),
        ),
        (
            "seven_day_opus",
            "seven-day-opus",
            "7-day Opus",
            Some(SEVEN_DAY),
        ),
        (
            "seven_day_sonnet",
            "seven-day-sonnet",
            "7-day Sonnet",
            Some(SEVEN_DAY),
        ),
        (
            "seven_day_cowork",
            "seven-day-cowork",
            "7-day Cowork",
            Some(SEVEN_DAY),
        ),
        ("iguana_necktie", "iguana-necktie", "Iguana Necktie", None),
    ] {
        let Some(reported) = payload.get(key).filter(|value| !value.is_null()) else {
            continue;
        };
        let Some(percent) = reported.get("utilization").and_then(Value::as_f64) else {
            continue;
        };
        if !percent.is_finite() || !(0.0..=100.0).contains(&percent) {
            continue;
        }
        limits.push(QuotaLimit {
            id: id.into(),
            label: label.into(),
            used: percent,
            limit: Some(100.0),
            percent,
            unit: "percent".into(),
            resets_at: reported
                .get("resets_at")
                .and_then(Value::as_str)
                .and_then(parse_rfc3339_ms),
            window_ms: window,
            forecast: None,
        });
    }
    if limits.is_empty() {
        return None;
    }
    Some(Quota {
        agent: "claude".into(),
        label: "Claude Code".into(),
        observed_at: Some(fetched_at),
        source: "reported".into(),
        plan,
        message: None,
        limits,
    })
}

fn codex_quota(home: &Path, latest_session: Option<&Path>) -> Option<Quota> {
    // The live API is the only source that preserves every metered bucket.
    // Rollout events carry one compatibility snapshot and can relabel a
    // model-specific pool as plain `codex`.
    #[cfg(not(test))]
    if let Some((observed_at, buckets)) = live_codex_rate_limits() {
        if let Some(quota) = codex_quota_from_buckets(Some(observed_at), &buckets) {
            return Some(quota);
        }
    }

    // Older Codex builds do not expose account/rateLimits/read.
    let (observed_at, value) = latest_codex_rate_limits(home, latest_session)?;
    codex_quota_from_buckets(observed_at, &[value])
}

fn codex_quota_from_buckets(observed_at: Option<i64>, buckets: &[Value]) -> Option<Quota> {
    let plan = buckets
        .iter()
        .find(|bucket| bucket.get("limit_id").and_then(Value::as_str) == Some("codex"))
        .or_else(|| buckets.first())
        .and_then(|bucket| bucket.get("plan_type"))
        .and_then(Value::as_str)
        .map(str::to_string);

    let mut limits = Vec::new();
    let multiple_buckets = buckets.len() > 1;
    for value in buckets {
        let bucket_id = value
            .get("limit_id")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .unwrap_or("codex");
        let bucket_name = value
            .get("limit_name")
            .and_then(Value::as_str)
            .filter(|name| !name.trim().is_empty());
        for (key, fallback) in [
            ("primary", "Primary limit"),
            ("secondary", "Secondary limit"),
        ] {
            let Some(block) = value.get(key).filter(|block| !block.is_null()) else {
                continue;
            };
            // A present block without a percentage is not a usable limit — skip it
            // rather than failing the whole snapshot (the other window may still
            // have data).
            let Some(percent) = block.get("used_percent").and_then(Value::as_f64) else {
                continue;
            };
            let minutes = block
                .get("window_minutes")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let window_label = block
                .get("limit_name")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| window_name(minutes).unwrap_or_else(|| fallback.to_string()));
            let label = match bucket_name {
                Some(name) => format!("{name} | {window_label}"),
                None if multiple_buckets => format!("Codex | {window_label}"),
                None => window_label,
            };
            let id = if minutes > 0 {
                format!("{bucket_id}:{key}:{minutes}")
            } else {
                format!("{bucket_id}:{key}")
            };
            limits.push(QuotaLimit {
                id,
                label,
                used: percent,
                // Codex supplies a percentage, not the underlying token allowance.
                limit: Some(100.0),
                percent,
                unit: "percent".into(),
                resets_at: block
                    .get("resets_at")
                    .and_then(Value::as_i64)
                    .map(|seconds| seconds * 1000),
                window_ms: (minutes > 0).then(|| minutes * 60 * 1000),
                forecast: None,
            });
        }
    }
    if limits.is_empty() {
        return None;
    }
    Some(Quota {
        agent: "codex".into(),
        label: "Codex CLI".into(),
        observed_at,
        source: "reported".into(),
        plan,
        message: None,
        limits,
    })
}

/// Normalize the app-server's camelCase multi-bucket response to the same
/// shape the rollout fallback already uses. When `rateLimitsByLimitId` exists,
/// it is authoritative. The legacy `rateLimits` value is already repeated in
/// that map and must not be counted twice.
fn codex_buckets_from_live_result(result: &Value) -> Vec<Value> {
    let mut buckets = Vec::new();
    if let Some(by_id) = result
        .get("rateLimitsByLimitId")
        .and_then(Value::as_object)
        .filter(|map| !map.is_empty())
    {
        for (id, bucket) in by_id {
            if let Some(normalized) = normalize_live_codex_bucket(bucket, Some(id)) {
                buckets.push(normalized);
            }
        }
    } else if let Some(bucket) = result.get("rateLimits") {
        if let Some(normalized) = normalize_live_codex_bucket(bucket, None) {
            buckets.push(normalized);
        }
    }

    // Stable order: the default pool first, then named or model pools.
    buckets.sort_by(|left, right| {
        let left_id = left
            .get("limit_id")
            .and_then(Value::as_str)
            .unwrap_or("codex");
        let right_id = right
            .get("limit_id")
            .and_then(Value::as_str)
            .unwrap_or("codex");
        (left_id != "codex", left_id).cmp(&(right_id != "codex", right_id))
    });
    buckets
}

fn normalize_live_codex_bucket(bucket: &Value, map_id: Option<&str>) -> Option<Value> {
    let bucket = bucket.as_object()?;
    let window = |key: &str| {
        bucket
            .get(key)
            .filter(|value| !value.is_null())
            .map(|value| {
                json!({
                    "used_percent": value.get("usedPercent").cloned().unwrap_or(Value::Null),
                    "window_minutes": value
                        .get("windowDurationMins")
                        .cloned()
                        .unwrap_or(Value::Null),
                    "resets_at": value.get("resetsAt").cloned().unwrap_or(Value::Null),
                })
            })
    };
    Some(json!({
        "limit_id": bucket
            .get("limitId")
            .filter(|value| !value.is_null())
            .cloned()
            .or_else(|| map_id.map(|id| Value::String(id.to_string())))
            .unwrap_or_else(|| Value::String("codex".into())),
        "limit_name": bucket.get("limitName").cloned().unwrap_or(Value::Null),
        "primary": window("primary"),
        "secondary": window("secondary"),
        "plan_type": bucket.get("planType").cloned().unwrap_or(Value::Null),
    }))
}

fn live_codex_rate_limits() -> Option<(i64, Vec<Value>)> {
    let resolved = crate::agent_proc::resolve_program("codex")?;
    let mut command = crate::agent_proc::build_command(&resolved);
    command
        .arg("app-server")
        .env("NO_COLOR", "1")
        .env("TERM", "dumb")
        .env("TERM_PROGRAM", "Duckweed")
        .env("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    crate::agent_proc::hide_console(&mut command);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }

    let mut child = command.spawn().ok()?;
    let pid = child.id();
    let Some(mut stdin) = child.stdin.take() else {
        stop_codex_app_server(&mut child, pid);
        return None;
    };
    let Some(stdout) = child.stdout.take() else {
        stop_codex_app_server(&mut child, pid);
        return None;
    };
    let (sender, receiver) = mpsc::sync_channel(1);
    let reader = match std::thread::Builder::new()
        .name("codex-quota-read".into())
        .spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = Vec::new();
            loop {
                line.clear();
                match reader.read_until(b'\n', &mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) if line.len() > CODEX_RPC_MAX_LINE_BYTES => continue,
                    Ok(_) => {}
                }
                let Ok(message) = serde_json::from_slice::<Value>(&line) else {
                    continue;
                };
                if message.get("id").and_then(Value::as_str) != Some("duckweed-rate-limits") {
                    continue;
                }
                let _ = sender.send(message.get("result").cloned());
                break;
            }
        }) {
        Ok(reader) => reader,
        Err(_) => {
            stop_codex_app_server(&mut child, pid);
            return None;
        }
    };

    let requests = [
        r#"{"jsonrpc":"2.0","id":"duckweed-init","method":"initialize","params":{"clientInfo":{"name":"duckweed","title":"Duckweed","version":"0.1.0"},"capabilities":{"experimentalApi":true,"requestAttestation":false}}}"#,
        r#"{"jsonrpc":"2.0","method":"initialized","params":{}}"#,
        r#"{"jsonrpc":"2.0","id":"duckweed-rate-limits","method":"account/rateLimits/read","params":{}}"#,
    ];
    let wrote = requests.iter().all(|request| {
        stdin
            .write_all(request.as_bytes())
            .and_then(|_| stdin.write_all(b"\n"))
            .is_ok()
    }) && stdin.flush().is_ok();
    let result = wrote
        .then(|| receiver.recv_timeout(CODEX_RATE_LIMIT_TIMEOUT).ok())
        .flatten()
        .flatten();

    stop_codex_app_server(&mut child, pid);
    let _ = reader.join();

    let result = result?;
    let buckets = codex_buckets_from_live_result(&result);
    (!buckets.is_empty()).then(|| (Utc::now().timestamp_millis(), buckets))
}

fn stop_codex_app_server(child: &mut std::process::Child, pid: u32) {
    crate::agent_proc::kill_tree(pid);
    let _ = child.kill();
    let _ = child.wait();
}

fn grok_quota(home: &Path) -> Option<Quota> {
    grok_quota_at(home, Utc::now().timestamp_millis())
}

/// Ask Grok Build to refresh the billing snapshot that its `/usage` view and
/// Duckweed both read. Each scan that reads Grok's quota calls this before
/// parsing the snapshot.
///
/// `grok agent stdio`, which powers Duckweed's custom agent UI, stopped
/// fetching billing data during startup in recent Grok releases. Merely
/// rescanning `unified.jsonl` therefore keeps returning an old percentage.
/// The dashboard still performs the official, read-only billing request as it
/// starts. It requires a terminal, so run it in a private PTY, wait only until
/// a newer snapshot appears, and always terminate the helper process. No model
/// prompt is sent and no inference credits are consumed.
fn refresh_grok_credit_snapshot(home: &Path) {
    let log = home.join(".grok/logs/unified.jsonl");
    let auth = home.join(".grok/auth.json");
    if !log.is_file() || !auth.is_file() {
        return;
    }

    let before = latest_grok_credit_config(home)
        .as_ref()
        .and_then(grok_credit_observed_at);

    let Some(program) = crate::agent_proc::resolve_program("grok") else {
        return;
    };
    let pty = native_pty_system();
    let Ok(pair) = pty.openpty(PtySize {
        rows: 24,
        cols: 80,
        pixel_width: 0,
        pixel_height: 0,
    }) else {
        return;
    };

    // npm installs `grok` as a `.cmd` shim on Windows. CreateProcess cannot
    // run those directly, so route them through cmd the same way agent_proc
    // does for claude/codex/opencode.
    let mut command = {
        #[cfg(windows)]
        {
            let batch = program
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| {
                    ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat")
                });
            if batch {
                let mut command = CommandBuilder::new("cmd");
                command.arg("/d");
                command.arg("/c");
                command.arg(&program);
                command
            } else {
                CommandBuilder::new(&program)
            }
        }
        #[cfg(not(windows))]
        {
            CommandBuilder::new(&program)
        }
    };
    command.arg("dashboard");
    command.cwd(home);
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    command.env("TERM_PROGRAM", "Duckweed");

    let Ok(mut child) = pair.slave.spawn_command(command) else {
        return;
    };
    drop(pair.slave);
    // Grok asks the terminal for its cursor position before drawing. A real
    // terminal answers DSR automatically; this private PTY has no emulator,
    // so answer the query when it arrives. The same thread drains TUI output
    // so the PTY buffer cannot fill before billing is fetched.
    if let (Ok(mut reader), Ok(mut writer)) =
        (pair.master.try_clone_reader(), pair.master.take_writer())
    {
        std::thread::spawn(move || {
            let mut buffer = [0_u8; 4096];
            let mut suffix = Vec::new();
            while let Ok(read) = reader.read(&mut buffer) {
                if read == 0 {
                    break;
                }
                suffix.extend_from_slice(&buffer[..read]);
                if suffix.windows(4).any(|window| window == b"\x1b[6n") {
                    let _ = writer.write_all(b"\x1b[1;1R");
                    let _ = writer.flush();
                }
                if suffix.len() > 3 {
                    suffix.drain(..suffix.len() - 3);
                }
            }
        });
    }

    let deadline = Instant::now() + GROK_REFRESH_TIMEOUT;
    let mut exited = false;
    while Instant::now() < deadline {
        let refreshed = latest_grok_credit_config(home)
            .as_ref()
            .and_then(grok_credit_observed_at)
            .is_some_and(|at| before.is_none_or(|previous| at > previous));
        if refreshed {
            break;
        }
        if child.try_wait().ok().flatten().is_some() {
            exited = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    if !exited {
        let _ = child.kill();
    }
    let _ = child.wait();
    drop(pair.master);
}

fn grok_credit_observed_at(value: &Value) -> Option<i64> {
    value
        .get("ts")
        .and_then(Value::as_str)
        .and_then(parse_rfc3339_ms)
}

/// Utilization from a Grok billing snapshot. A bare number is the usual form;
/// `{val: n}` matches the wrapper used for the on-demand counters.
fn grok_credit_usage_percent(config: &Value) -> Option<f64> {
    let value = config.get("creditUsagePercent")?;
    value
        .as_f64()
        .or_else(|| value.get("val").and_then(Value::as_f64))
}

fn grok_quota_at(home: &Path, now: i64) -> Option<Quota> {
    let value = latest_grok_credit_config(home)?;
    let context = value.get("ctx")?;
    let config = context.get("config")?;
    let period = config.get("currentPeriod");
    // Proto3 JSON omits `creditUsagePercent` when it is 0. After a weekly
    // reset Grok still writes a billing snapshot with the new window, just
    // no percent field — requiring the field made Usage say there was no
    // snapshot at all.
    let reported_percent = grok_credit_usage_percent(config);
    let kind = period
        .and_then(|value| value.get("type"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let period_start = period
        .and_then(|value| value.get("start"))
        .and_then(Value::as_str)
        .and_then(parse_rfc3339_ms)
        .or_else(|| {
            config
                .get("billingPeriodStart")
                .and_then(Value::as_str)
                .and_then(parse_rfc3339_ms)
        });
    let reported_reset = period
        .and_then(|value| value.get("end"))
        .and_then(Value::as_str)
        .and_then(parse_rfc3339_ms)
        .or_else(|| {
            config
                .get("billingPeriodEnd")
                .and_then(Value::as_str)
                .and_then(parse_rfc3339_ms)
        });
    // Prefer the provider's actual boundaries. This matters for monthly
    // periods, whose length is not always the 30-day display fallback.
    let window_ms = reported_reset
        .zip(period_start)
        .and_then(|(end, start)| (end > start).then_some(end - start))
        .or_else(|| period_window_ms(kind));
    if reported_percent.is_none() && period.is_none() && period_start.is_none() {
        return None;
    }
    let expired = reported_reset.is_some_and(|reset| reset <= now);
    let resets_at = match (reported_reset, window_ms) {
        (Some(reset), Some(window)) if expired => {
            let elapsed_periods = now.saturating_sub(reset) / window + 1;
            Some(reset.saturating_add(window.saturating_mul(elapsed_periods)))
        }
        (reset, _) => reset,
    };
    // Usage belongs to a billing period, not to the account forever. Once the
    // saved period has ended, carrying its percentage into the next one is
    // strictly wrong. Grok will replace this inferred reset state the next
    // time it writes a billing snapshot. A live window with no percent is
    // the proto3 zero, not a missing snapshot.
    let percent = if expired && window_ms.is_some() {
        0.0
    } else {
        reported_percent.unwrap_or(0.0)
    };

    Some(Quota {
        agent: "grok".into(),
        label: "Grok CLI".into(),
        observed_at: grok_credit_observed_at(&value),
        source: "reported".into(),
        plan: context
            .get("subscriptionTier")
            .and_then(Value::as_str)
            .map(str::to_string),
        message: (expired && window_ms.is_some()).then(|| {
            "Grok has not saved usage for the new period yet. Showing the reset allowance until its next snapshot."
                .into()
        }),
        limits: vec![QuotaLimit {
            id: "credits".into(),
            label: period_name(kind).into(),
            used: percent,
            limit: Some(100.0),
            percent,
            unit: "percent".into(),
            resets_at,
            window_ms,
            forecast: None,
        }],
    })
}

fn parse_rfc3339_ms(value: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|date| date.timestamp_millis())
}

fn period_name(kind: &str) -> &'static str {
    match kind {
        "USAGE_PERIOD_TYPE_DAILY" => "Daily credit limit",
        "USAGE_PERIOD_TYPE_MONTHLY" => "Monthly credit limit",
        "USAGE_PERIOD_TYPE_WEEKLY" => "Weekly credit limit",
        _ => "Credit limit",
    }
}

/// Grok reports the period kind rather than its length; the names are fixed.
fn period_window_ms(kind: &str) -> Option<i64> {
    const DAY: i64 = 24 * 60 * 60 * 1000;
    match kind {
        "USAGE_PERIOD_TYPE_DAILY" => Some(DAY),
        "USAGE_PERIOD_TYPE_WEEKLY" => Some(7 * DAY),
        "USAGE_PERIOD_TYPE_MONTHLY" => Some(30 * DAY),
        _ => None,
    }
}

fn window_name(minutes: i64) -> Option<String> {
    match minutes {
        0 => None,
        m if m % (60 * 24) == 0 => Some(format!("{}-day limit", m / (60 * 24))),
        m if m % 60 == 0 => Some(format!("{}-hour limit", m / 60)),
        m => Some(format!("{m}-minute limit")),
    }
}

/// Read only a bounded tail. Both files store running snapshots, so older
/// entries cannot improve the answer.
fn read_tail(path: &Path, bytes: u64) -> Option<String> {
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    file.seek(SeekFrom::Start(len.saturating_sub(bytes))).ok()?;
    let mut buffer = Vec::new();
    file.read_to_end(&mut buffer).ok()?;
    Some(String::from_utf8_lossy(&buffer).into_owned())
}

/// Whether a Codex `rate_limits` object describes the shared account pool and
/// has at least one window we can meter.
///
/// Codex now writes separate pools for some models (for example
/// `codex_bengalfox` for GPT-5.3-Codex-Spark). Those percentages do not
/// describe the shared Codex and Work allowance shown by the account usage
/// page, so presenting one in the Codex CLI card can incorrectly show 100%
/// remaining while the shared pool is partly consumed. Legacy snapshots did
/// not include `limit_id`; those are still the shared pool.
///
/// After the account is exhausted, newer sessions may also write a
/// `rate_limits` event with `primary`/`secondary` null (sometimes only a
/// credits stub). Those must be skipped so we keep the last usable shared
/// snapshot instead of showing "unavailable".
fn codex_rate_limits_usable(limits: &Value) -> bool {
    if limits.is_null() {
        return false;
    }
    match limits.get("limit_id") {
        None | Some(Value::Null) => {}
        Some(Value::String(id)) if id == "codex" => {}
        _ => return false,
    }
    for key in ["primary", "secondary"] {
        if limits
            .get(key)
            .filter(|block| !block.is_null())
            .and_then(|block| block.get("used_percent"))
            .and_then(Value::as_f64)
            .is_some()
        {
            return true;
        }
    }
    false
}

/// Usable `rate_limits` payload from one session tail, newest line first.
fn codex_rate_limits_from_session(path: &Path) -> Option<(Option<i64>, Value)> {
    read_tail(path, 512 * 1024)?
        .lines()
        .rev()
        .filter(|line| line.contains("rate_limits"))
        .find_map(|line| {
            let value: Value = serde_json::from_str(line).ok()?;
            let limits = value.get("payload")?.get("rate_limits")?;
            if !codex_rate_limits_usable(limits) {
                return None;
            }
            let at = value
                .get("timestamp")
                .and_then(Value::as_str)
                .and_then(parse_rfc3339_ms);
            Some((at, limits.clone()))
        })
}

/// The newest *usable* `rate_limits` payload across Codex sessions, with the
/// time the CLI wrote it. Prefer the session the index pass already found as
/// latest so the common path stays cheap; only walk other sessions when that
/// one has no meterable snapshot (typical once the account is exhausted and
/// newer rollouts write null primary/secondary).
fn latest_codex_rate_limits(
    home: &Path,
    latest_session: Option<&Path>,
) -> Option<(Option<i64>, Value)> {
    if let Some(path) = latest_session {
        if let Some(found) = codex_rate_limits_from_session(path) {
            return Some(found);
        }
    }

    let mut sessions: Vec<(std::time::SystemTime, PathBuf)> =
        crate::usage::sources::discover("codex", home)
            .into_iter()
            .filter_map(|path| {
                if latest_session.is_some_and(|latest| latest == path.as_path()) {
                    return None;
                }
                let modified = std::fs::metadata(&path).ok()?.modified().ok()?;
                Some((modified, path))
            })
            .collect();
    sessions.sort_by(|a, b| b.0.cmp(&a.0));

    for (_, path) in sessions {
        if let Some(found) = codex_rate_limits_from_session(&path) {
            return Some(found);
        }
    }
    None
}

/// Grok persists the same credit percentage shown by its `/usage` command in
/// its unified shell log.
fn latest_grok_credit_config(home: &Path) -> Option<Value> {
    let path = home.join(".grok/logs/unified.jsonl");
    latest_json_line_containing(&path, b"billing: fetched credits config")
}

/// Search a growing JSONL file from newest to oldest without assuming the
/// wanted event is still inside a fixed-size tail. Grok can write megabytes of
/// unrelated diagnostics after its last billing refresh, which used to make a
/// valid credit snapshot disappear from Usage once it fell beyond 1 MiB.
///
/// Reading backwards keeps memory bounded while still finding the newest
/// matching event regardless of how large the log becomes.
fn latest_json_line_containing(path: &Path, needle: &[u8]) -> Option<Value> {
    const CHUNK_BYTES: usize = 256 * 1024;

    let mut file = std::fs::File::open(path).ok()?;
    let mut end = file.metadata().ok()?.len();
    let mut suffix = Vec::new();

    while end > 0 {
        let start = end.saturating_sub(CHUNK_BYTES as u64);
        let mut data = vec![0; (end - start) as usize];
        file.seek(SeekFrom::Start(start)).ok()?;
        file.read_exact(&mut data).ok()?;
        data.extend_from_slice(&suffix);

        let scan_from = if start == 0 {
            0
        } else if let Some(newline) = data.iter().position(|byte| *byte == b'\n') {
            newline + 1
        } else {
            suffix = data;
            end = start;
            continue;
        };

        for line in data[scan_from..].split(|byte| *byte == b'\n').rev() {
            if line.windows(needle.len()).any(|window| window == needle) {
                if let Ok(value) = serde_json::from_slice(line) {
                    return Some(value);
                }
            }
        }

        suffix = data[..scan_from.saturating_sub(1)].to_vec();
        end = start;
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_names_follow_provider_minutes() {
        assert_eq!(window_name(10080).as_deref(), Some("7-day limit"));
        assert_eq!(window_name(300).as_deref(), Some("5-hour limit"));
        assert_eq!(window_name(45).as_deref(), Some("45-minute limit"));
        assert!(window_name(0).is_none());
    }

    #[test]
    fn only_agents_that_can_report_limits_receive_cards() {
        let used = HashSet::from(["claude", "opencode", "claudex", "antigravity", "grok"]);
        let empty = std::env::temp_dir().join("duckweed-no-such-home");
        let history = std::env::temp_dir().join(format!(
            "duckweed-quota-history-empty-{}",
            std::process::id()
        ));
        let quotas = build(&used, &empty, &history, None, &HashMap::new());
        // No official Antigravity reading exists in this home.
        assert_eq!(quotas.len(), 2);
        assert!(quotas.iter().all(|quota| quota.source == "unavailable"));
        assert!(quotas.iter().any(|quota| quota.agent == "claude"));
        assert!(quotas.iter().any(|quota| quota.agent == "grok"));
        assert!(!quotas.iter().any(|quota| quota.agent == "opencode"));
        assert!(!quotas.iter().any(|quota| quota.agent == "claudex"));
        assert!(!quotas.iter().any(|quota| quota.agent == "antigravity"));
        assert!(!quotas.iter().any(|quota| quota.agent == "codex"));
        let _ = std::fs::remove_file(&history);
    }

    /// One hour of lookback, in the units the burn maths works in.
    const HOUR: i64 = 60 * 60 * 1000;

    fn sample_quota(agent: &str, limits: Vec<(&str, f64)>) -> Quota {
        Quota {
            agent: agent.into(),
            label: agent.into(),
            observed_at: None,
            source: "reported".into(),
            plan: None,
            message: None,
            limits: limits
                .into_iter()
                .map(|(id, percent)| QuotaLimit {
                    id: id.into(),
                    label: id.into(),
                    used: percent,
                    limit: Some(100.0),
                    percent,
                    unit: "percent".into(),
                    resets_at: None,
                    window_ms: None,
                    forecast: None,
                })
                .collect(),
        }
    }

    /// Soonest empty across the card's limits — the old card-level headline,
    /// kept here so the per-limit forecasts stay comparable to it.
    fn soonest_runs_out(quota: &Quota) -> Option<i64> {
        quota
            .limits
            .iter()
            .filter_map(|limit| limit.forecast.as_ref()?.runs_out_at)
            .min()
    }

    #[test]
    fn burn_rate_uses_last_hour_and_picks_the_tightest_limit() {
        let now = 1_700_000_000_000i64;
        let mut history = QuotaHistory {
            samples: vec![
                QuotaSample {
                    at: now - HOUR,
                    agent: "claude".into(),
                    limit_id: "five-hour".into(),
                    percent: 50.0,
                },
                QuotaSample {
                    at: now - HOUR,
                    agent: "claude".into(),
                    limit_id: "seven-day".into(),
                    percent: 10.0,
                },
            ],
        };
        // 5h: 50% → 90% in 1h = 40%/h, remaining 10% → 15 min
        // week: 10% → 12% in 1h = 2%/h, remaining 88% → 44h
        let mut quota = sample_quota("claude", vec![("five-hour", 90.0), ("seven-day", 12.0)]);
        apply_estimate(&mut quota, &mut history, now, None);
        assert!(quota.limits.iter().all(|limit| limit
            .forecast
            .as_ref()
            .is_some_and(|forecast| forecast.basis == "recent")));
        let until = soonest_runs_out(&quota).expect("eta");
        let eta_min = (until - now) as f64 / 60_000.0;
        assert!(
            (eta_min - 15.0).abs() < 1.0,
            "expected ~15 min from 5h window, got {eta_min}"
        );
    }

    #[test]
    fn weekly_limit_can_bind_even_when_short_window_is_almost_full_remaining() {
        let now = 1_700_000_000_000i64;
        let mut history = QuotaHistory {
            samples: vec![
                QuotaSample {
                    at: now - HOUR,
                    agent: "claude".into(),
                    limit_id: "five-hour".into(),
                    percent: 1.0,
                },
                QuotaSample {
                    at: now - HOUR,
                    agent: "claude".into(),
                    limit_id: "seven-day".into(),
                    percent: 90.0,
                },
            ],
        };
        // 5h barely moved; week 90→99 = 9%/h, remaining 1% → ~6.7 min
        let mut quota = sample_quota("claude", vec![("five-hour", 2.0), ("seven-day", 99.0)]);
        apply_estimate(&mut quota, &mut history, now, None);
        let until = soonest_runs_out(&quota).expect("eta");
        let eta_min = (until - now) as f64 / 60_000.0;
        assert!(
            (eta_min - (1.0 / 9.0) * 60.0).abs() < 1.0,
            "expected weekly to bind near 6–7 min, got {eta_min}"
        );
    }

    /// Weighting by recency is the whole point: an hour that sat idle until the
    /// last quarter should read much closer to the pace of that quarter than a
    /// flat hourly average would.
    #[test]
    fn recent_minutes_outweigh_the_quiet_start_of_the_hour() {
        let now = 1_700_000_000_000i64;
        let minute = 60 * 1000;
        let mut history = QuotaHistory {
            samples: [60, 30, 15]
                .into_iter()
                .map(|ago| QuotaSample {
                    at: now - ago * minute,
                    agent: "claude".into(),
                    limit_id: "five-hour".into(),
                    percent: 20.0,
                })
                .collect(),
        };
        // Nothing for 45 minutes, then 10 points in the last 15.
        let mut quota = sample_quota("claude", vec![("five-hour", 30.0)]);
        apply_estimate(&mut quota, &mut history, now, None);

        let forecast = quota.limits[0].forecast.as_ref().expect("forecast");
        assert_eq!(forecast.basis, "recent");
        // A five-minute half-life gives the last quarter hour 87.5% weight.
        assert!((forecast.per_hour - 35.01).abs() < 0.05, "{forecast:?}");
    }

    /// The weight curve must be smooth. Banded weights made the displayed pace
    /// step down as a sample aged past a boundary, with nothing having
    /// happened; a minute of waiting should barely move the number.
    #[test]
    fn the_pace_does_not_jump_as_a_sample_ages() {
        let minute = 60 * 1000;
        let pace_at = |offset: i64| {
            let now = 1_700_000_000_000i64 + offset;
            let mut history = QuotaHistory {
                samples: [60, 30, 16]
                    .into_iter()
                    .map(|ago| QuotaSample {
                        at: 1_700_000_000_000i64 - ago * minute,
                        agent: "claude".into(),
                        limit_id: "five-hour".into(),
                        percent: 20.0,
                    })
                    .collect(),
            };
            let mut quota = sample_quota("claude", vec![("five-hour", 30.0)]);
            quota.observed_at = Some(1_700_000_000_000i64);
            apply_estimate(&mut quota, &mut history, now, None);
            quota.limits[0]
                .forecast
                .as_ref()
                .expect("forecast")
                .per_hour
        };
        // The 16-minute-old sample crosses the old 15-minute band here.
        let before = pace_at(0);
        let after = pace_at(2 * minute);
        assert!(
            (before - after).abs() < 0.6,
            "pace jumped from {before} to {after}"
        );
    }

    /// Ten minutes of substantial usage should already dominate the old average.
    #[test]
    fn ten_minutes_of_usage_dominate_the_window_average() {
        let now = 1_700_000_000_000i64;
        let minute = 60 * 1000;
        let mut history = QuotaHistory {
            samples: vec![QuotaSample {
                at: now - 10 * minute,
                agent: "claude".into(),
                limit_id: "five-hour".into(),
                percent: 40.0,
            }],
        };
        // 10 points in 10 minutes is 60%/h; the window average is 40% over the
        // 4 elapsed hours, i.e. 10%/h.
        let mut quota = sample_quota("claude", vec![("five-hour", 50.0)]);
        quota.limits[0].window_ms = Some(5 * HOUR);
        quota.limits[0].resets_at = Some(now + HOUR);
        apply_estimate(&mut quota, &mut history, now, None);

        let forecast = quota.limits[0].forecast.as_ref().expect("forecast");
        assert_eq!(forecast.basis, "recent");
        assert!(
            forecast.per_hour > 53.0 && forecast.per_hour < 54.0,
            "expected the recent 60 percent per hour to dominate, got {forecast:?}"
        );
    }

    /// A small sustained rate remains useful evidence for a weekly quota.
    #[test]
    fn a_slow_observed_hour_is_not_overridden_by_the_window_average() {
        let now = 1_700_000_000_000i64;
        let mut history = QuotaHistory {
            samples: vec![QuotaSample {
                at: now - HOUR,
                agent: "claude".into(),
                limit_id: "seven-day".into(),
                percent: 40.0,
            }],
        };
        let mut quota = sample_quota("claude", vec![("seven-day", 41.0)]);
        quota.limits[0].window_ms = Some(7 * 24 * HOUR);
        // Half the week gone, 40% used → a 0.48%/h average.
        quota.limits[0].resets_at = Some(now + 84 * HOUR);
        apply_estimate(&mut quota, &mut history, now, None);

        let forecast = quota.limits[0].forecast.as_ref().expect("forecast");
        assert!(
            forecast.confidence > 0.99,
            "an observed hour should dominate: {forecast:?}"
        );
        assert!((forecast.per_hour - 1.0).abs() < 0.01, "{forecast:?}");
    }

    /// A weekly limit burning hard right now still reports that pace — the
    /// allowance it buys is stated in hours of use. Only the calendar date it
    /// implies is stretched by how much of the day is actually spent working.
    #[test]
    fn a_weekly_limit_keeps_the_live_pace_but_not_a_sleepless_calendar() {
        let now = 1_700_000_000_000i64;
        let mut history = QuotaHistory {
            samples: vec![QuotaSample {
                at: now - HOUR,
                agent: "claude".into(),
                limit_id: "seven-day".into(),
                percent: 40.0,
            }],
        };
        // 10 points in the last hour, 50% left.
        let mut quota = sample_quota("claude", vec![("seven-day", 50.0)]);
        quota.limits[0].window_ms = Some(7 * 24 * HOUR);
        quota.limits[0].resets_at = Some(now + 4 * 24 * HOUR);
        apply_estimate(&mut quota, &mut history, now, Some(0.25));

        let forecast = quota.limits[0].forecast.as_ref().expect("forecast");
        // Blended against a 0.6%/h window average, but the live hour dominates.
        assert!(forecast.per_hour > 6.0, "{forecast:?}");
        let hours = forecast.usage_hours_left.expect("budget");
        assert!(
            (hours - 50.0 / forecast.per_hour).abs() < 0.01,
            "the budget is the pace applied to what is left: {forecast:?}"
        );
        // A quarter of the clock spent working stretches the date, not the
        // pace — in proportion to how much of the pace the live hour set.
        let wall_hours = (forecast.runs_out_at.expect("eta") - now) as f64 / HOUR as f64;
        assert!(
            wall_hours > hours * 1.5,
            "expected the calendar to outrun the budget, got {wall_hours}h vs {hours}h"
        );
        assert_eq!(forecast.duty, Some(0.25));
    }

    /// The same correction must not touch a five-hour window: inside one you
    /// keep working, and deflating the pace would hide a session about to end.
    #[test]
    fn a_five_hour_window_is_never_deflated_by_the_duty_cycle() {
        let now = 1_700_000_000_000i64;
        let mut history = QuotaHistory {
            samples: vec![QuotaSample {
                at: now - HOUR,
                agent: "claude".into(),
                limit_id: "five-hour".into(),
                percent: 40.0,
            }],
        };
        let mut quota = sample_quota("claude", vec![("five-hour", 80.0)]);
        quota.limits[0].window_ms = Some(5 * HOUR);
        quota.limits[0].resets_at = Some(now + 2 * HOUR);
        apply_estimate(&mut quota, &mut history, now, Some(0.25));

        let forecast = quota.limits[0].forecast.as_ref().expect("forecast");
        assert!(forecast.duty.is_none(), "{forecast:?}");
        let wall_hours = (forecast.runs_out_at.expect("eta") - now) as f64 / HOUR as f64;
        let budget = forecast.usage_hours_left.expect("budget");
        assert!((wall_hours - budget).abs() < 0.05, "{forecast:?}");
    }

    /// A weekly limit read only through the last hour is a weekly limit read
    /// through a keyhole; the lookback has to widen with the window.
    #[test]
    fn the_lookback_widens_with_the_window() {
        assert_eq!(lookback_ms(Some(5 * HOUR)), MIN_LOOKBACK_MS);
        assert_eq!(lookback_ms(Some(7 * 24 * HOUR)), 7 * 24 * HOUR / 10);
        assert_eq!(lookback_ms(Some(30 * 24 * HOUR)), MAX_LOOKBACK_MS);
        assert_eq!(lookback_ms(None), MIN_LOOKBACK_MS);
    }

    /// A window whose length and reset are both known needs no guess at how
    /// big a fall counts as a reset — and catches the one the guess misses.
    #[test]
    fn samples_from_before_the_window_opened_are_cut_exactly() {
        let now = 1_700_000_000_000i64;
        let window = 5 * HOUR;
        let history = QuotaHistory {
            samples: vec![
                // Last window ended at 3%, so the reset is far too small a drop
                // for the fallback heuristic to see.
                QuotaSample {
                    at: now - 90 * 60 * 1000,
                    agent: "claude".into(),
                    limit_id: "five-hour".into(),
                    percent: 3.0,
                },
                QuotaSample {
                    at: now - 30 * 60 * 1000,
                    agent: "claude".into(),
                    limit_id: "five-hour".into(),
                    percent: 0.0,
                },
            ],
        };
        let mut quota = sample_quota("claude", vec![("five-hour", 5.0)]);
        quota.limits[0].window_ms = Some(window);
        // The window opened an hour ago.
        quota.limits[0].resets_at = Some(now + window - HOUR);

        // Only the post-open samples count: 0 → 5% over 30 min = 10%/h.
        let cut = recent_burn("claude", now, &quota.limits[0], &history, now).expect("burn");
        assert!((cut.per_hour - 10.0).abs() < 0.2, "{}", cut.per_hour);

        // Without a window length there is nothing to cut on, so the fallback
        // heuristic keeps the pre-reset reading and the pace is dragged down.
        quota.limits[0].window_ms = None;
        let uncut = recent_burn("claude", now, &quota.limits[0], &history, now).expect("burn");
        assert!(
            uncut.per_hour < cut.per_hour - 0.1,
            "the stale reading should still weigh on the fallback: {} vs {}",
            uncut.per_hour,
            cut.per_hour
        );
    }

    /// The provider's answer is cached for minutes and its log lines are
    /// re-read every scan. Restamping either with the current clock invents a
    /// flat stretch in the newest, heaviest-weighted minutes — which reads as
    /// "idle" in the middle of an active session.
    #[test]
    fn re_reading_one_observation_does_not_forge_a_plateau() {
        let now = 1_700_000_000_000i64;
        let observed = now - 4 * 60 * 1000;
        let mut history = QuotaHistory {
            samples: vec![QuotaSample {
                at: now - 34 * 60 * 1000,
                agent: "claude".into(),
                limit_id: "five-hour".into(),
                percent: 40.0,
            }],
        };
        let mut quota = sample_quota("claude", vec![("five-hour", 45.0)]);
        quota.observed_at = Some(observed);
        apply_estimate(&mut quota, &mut history, now, None);
        assert_eq!(history.samples.len(), 2);
        assert_eq!(history.samples[1].at, observed);
        let first = quota.limits[0]
            .forecast
            .as_ref()
            .expect("forecast")
            .per_hour;

        // Three more scans over the next few minutes, all serving the same
        // cached reading.
        for later in [1, 3, 6] {
            let mut repeat = sample_quota("claude", vec![("five-hour", 45.0)]);
            repeat.observed_at = Some(observed);
            apply_estimate(&mut repeat, &mut history, now + later * 60 * 1000, None);
        }
        assert_eq!(history.samples.len(), 2, "{:?}", history.samples.len());
        // 5 points over the 30 minutes the provider actually reported.
        assert!((first - 10.0).abs() < 0.2, "{first}");
    }

    /// The weights must not distort a steady pace — a limit burning evenly all
    /// hour reports exactly that pace, whichever band the time falls in.
    #[test]
    fn a_steady_hour_is_unchanged_by_the_weights() {
        let now = 1_700_000_000_000i64;
        let minute = 60 * 1000;
        let mut history = QuotaHistory {
            samples: [60, 45, 30, 15]
                .into_iter()
                .map(|ago| QuotaSample {
                    at: now - ago * minute,
                    agent: "claude".into(),
                    limit_id: "five-hour".into(),
                    // 12%/h, sampled every quarter hour.
                    percent: 20.0 + (60 - ago) as f64 * 0.2,
                })
                .collect(),
        };
        let mut quota = sample_quota("claude", vec![("five-hour", 32.0)]);
        apply_estimate(&mut quota, &mut history, now, None);

        let forecast = quota.limits[0].forecast.as_ref().expect("forecast");
        assert!((forecast.per_hour - 12.0).abs() < 0.01, "{forecast:?}");
    }

    #[test]
    fn reset_drop_does_not_produce_infinite_or_negative_burn() {
        let now = 1_700_000_000_000i64;
        let mut history = QuotaHistory {
            samples: vec![
                // Pre-reset: fully used
                QuotaSample {
                    at: now - HOUR,
                    agent: "claude".into(),
                    limit_id: "five-hour".into(),
                    percent: 100.0,
                },
                // Post-reset: back to empty, then mild use
                QuotaSample {
                    at: now - 30 * 60 * 1000,
                    agent: "claude".into(),
                    limit_id: "five-hour".into(),
                    percent: 0.0,
                },
            ],
        };
        let mut quota = sample_quota("claude", vec![("five-hour", 10.0)]);
        apply_estimate(&mut quota, &mut history, now, None);
        // 0 → 10% over 30 min = 20%/h, remaining 90% → 4.5h
        let until = soonest_runs_out(&quota).expect("post-reset eta");
        let eta_h = (until - now) as f64 / 3_600_000.0;
        assert!(
            (eta_h - 4.5).abs() < 0.2,
            "expected ~4.5h after reset, got {eta_h}"
        );
    }

    #[test]
    fn a_known_reset_boundary_immediately_restarts_the_five_hour_eta() {
        let now = 1_700_000_000_000i64;
        let minute = 60 * 1000;
        let mut history = QuotaHistory {
            samples: vec![
                // The previous window was exhausted.
                QuotaSample {
                    at: now - 8 * minute,
                    agent: "claude".into(),
                    limit_id: "five-hour".into(),
                    percent: 100.0,
                },
                // Duckweed's first fetch arrived three minutes after reset.
                QuotaSample {
                    at: now - 4 * minute,
                    agent: "claude".into(),
                    limit_id: "five-hour".into(),
                    percent: 4.0,
                },
                QuotaSample {
                    at: now - 3 * minute,
                    agent: "claude".into(),
                    limit_id: "five-hour".into(),
                    percent: 8.0,
                },
            ],
        };
        let mut quota = sample_quota("claude", vec![("five-hour", 18.0)]);
        quota.limits[0].window_ms = Some(5 * HOUR);
        // Seven minutes into the new window, matching the rollover where the
        // UI previously showed only "82% left".
        quota.limits[0].resets_at = Some(now + 5 * HOUR - 7 * minute);
        apply_estimate(&mut quota, &mut history, now, None);

        let forecast = quota.limits[0]
            .forecast
            .as_ref()
            .expect("forecast should restart after reset");
        let eta_minutes = forecast.usage_hours_left.expect("usage time left") * 60.0;
        // 18% over seven minutes leaves about 32 minutes at the same pace.
        assert!((eta_minutes - 31.9).abs() < 1.0, "{forecast:?}");
        assert!(
            forecast.runs_out_at.expect("run-out") < quota.limits[0].resets_at.unwrap(),
            "{forecast:?}"
        );
    }

    #[test]
    fn exhausted_limit_runs_out_now() {
        let now = 1_700_000_000_000i64;
        let mut history = QuotaHistory::default();
        let mut quota = sample_quota("claude", vec![("five-hour", 100.0), ("seven-day", 40.0)]);
        apply_estimate(&mut quota, &mut history, now, None);
        let spent = quota.limits[0].forecast.as_ref().expect("forecast");
        assert_eq!(spent.basis, "exhausted");
        assert_eq!(spent.runs_out_at, Some(now));
        // The week is untouched by the 5-hour window running dry.
        assert!(quota.limits[1].forecast.is_none());
    }

    /// Confirmed inactivity must not fall back to an old, faster window average.
    #[test]
    fn idle_limit_does_not_resurrect_the_window_average() {
        let now = 1_700_000_000_000i64;
        let mut history = QuotaHistory {
            samples: vec![QuotaSample {
                at: now - HOUR,
                agent: "claude".into(),
                limit_id: "five-hour".into(),
                percent: 40.0,
            }],
        };
        let mut quota = sample_quota("claude", vec![("five-hour", 40.0)]);
        // 4 of the 5 hours elapsed: 40% in 4h = 10%/h.
        quota.limits[0].window_ms = Some(5 * 60 * 60 * 1000);
        quota.limits[0].resets_at = Some(now + 60 * 60 * 1000);
        apply_estimate(&mut quota, &mut history, now, None);

        assert!(quota.limits[0].forecast.is_none());
    }

    /// Every provider and quota window must respond equally to a changed pace.
    #[test]
    fn recent_changes_dominate_every_provider_and_window() {
        let now = 1_700_000_000_000i64;
        let minute = 60_000;
        for agent in ["claude", "codex", "grok"] {
            for window in [5 * HOUR, 7 * 24 * HOUR, 30 * 24 * HOUR] {
                for (old_rate, new_rate) in [(4.0, 40.0), (40.0, 4.0), (40.0, 0.0)] {
                    let mut history = QuotaHistory::default();
                    let mut percent = 10.0;
                    for elapsed in 0..=60 {
                        if elapsed > 0 {
                            percent += if elapsed <= 45 { old_rate } else { new_rate } / 60.0;
                        }
                        history.samples.push(QuotaSample {
                            at: now - (60 - elapsed) * minute,
                            agent: agent.into(),
                            limit_id: "pool".into(),
                            percent,
                        });
                    }
                    let mut quota = sample_quota(agent, vec![("pool", percent)]);
                    quota.limits[0].window_ms = Some(window);
                    quota.limits[0].resets_at = Some(now + window / 2);
                    apply_estimate(&mut quota, &mut history, now, None);
                    let forecast = quota.limits[0].forecast.as_ref().expect("forecast");
                    let expected = 0.125 * old_rate + 0.875 * new_rate;
                    assert!(
                        (forecast.per_hour - expected).abs() < 0.02,
                        "{agent}, {window}, {old_rate} -> {new_rate}: {forecast:?}"
                    );
                    assert!(
                        (forecast.usage_hours_left.unwrap()
                            - (100.0 - percent) / forecast.per_hour)
                            .abs()
                            < 0.001
                    );
                }
            }
        }
    }

    #[test]
    fn five_ten_and_fifteen_minutes_have_progressively_more_influence() {
        let now = 1_700_000_000_000i64;
        for (minutes, share) in [(5, 0.5), (10, 0.75), (15, 0.875), (30, 0.984375)] {
            let mut history = QuotaHistory {
                samples: [60, minutes]
                    .into_iter()
                    .map(|ago| QuotaSample {
                        at: now - ago * 60_000,
                        agent: "claude".into(),
                        limit_id: "pool".into(),
                        percent: 20.0,
                    })
                    .collect(),
            };
            let mut quota = sample_quota("claude", vec![("pool", 20.0 + minutes as f64)]);
            apply_estimate(&mut quota, &mut history, now, None);
            let forecast = quota.limits[0].forecast.as_ref().unwrap();
            assert!(
                (forecast.per_hour - 60.0 * share).abs() < 0.02,
                "{forecast:?}"
            );
        }
    }

    #[test]
    fn a_two_hour_plateau_cannot_keep_an_old_countdown_alive() {
        let now = 1_700_000_000_000i64;
        let mut history = QuotaHistory {
            samples: (0..=120)
                .step_by(2)
                .map(|ago| QuotaSample {
                    at: now - ago * 60_000,
                    agent: "claude".into(),
                    limit_id: "pool".into(),
                    percent: 88.0,
                })
                .collect(),
        };
        let mut quota = sample_quota("claude", vec![("pool", 88.0)]);
        quota.limits[0].window_ms = Some(5 * HOUR);
        quota.limits[0].resets_at = Some(now + 2 * HOUR);
        apply_estimate(&mut quota, &mut history, now, None);
        assert!(quota.limits[0].forecast.is_none());
    }

    #[test]
    fn stale_snapshots_cannot_rebase_the_same_eta_forever() {
        let now = 1_700_000_000_000i64;
        let mut history = QuotaHistory {
            samples: vec![QuotaSample {
                at: now - HOUR,
                agent: "codex".into(),
                limit_id: "pool".into(),
                percent: 30.0,
            }],
        };
        let mut quota = sample_quota("codex", vec![("pool", 88.0)]);
        quota.observed_at = Some(now - 16 * 60_000);
        quota.limits[0].window_ms = Some(5 * HOUR);
        quota.limits[0].resets_at = Some(now + 2 * HOUR);
        apply_estimate(&mut quota, &mut history, now, None);
        assert!(quota.limits[0].forecast.is_none());
    }

    #[test]
    fn histories_are_isolated_by_agent_and_limit() {
        let now = 1_700_000_000_000i64;
        let mut history = QuotaHistory { samples: vec![] };
        for (agent, id, percent) in [
            ("claude", "pool", 80.0),
            ("codex", "pool", 10.0),
            ("claude", "other", 10.0),
        ] {
            history.samples.push(QuotaSample {
                at: now - HOUR,
                agent: agent.into(),
                limit_id: id.into(),
                percent,
            });
        }
        let mut quota = sample_quota("claude", vec![("pool", 90.0), ("other", 40.0)]);
        apply_estimate(&mut quota, &mut history, now, None);
        assert!((quota.limits[0].forecast.as_ref().unwrap().per_hour - 10.0).abs() < 0.01);
        assert!((quota.limits[1].forecast.as_ref().unwrap().per_hour - 30.0).abs() < 0.01);
    }

    #[test]
    fn a_flat_untouched_window_has_nothing_to_project() {
        let now = 1_700_000_000_000i64;
        let mut history = QuotaHistory::default();
        let mut quota = sample_quota("claude", vec![("five-hour", 0.0)]);
        quota.limits[0].window_ms = Some(5 * 60 * 60 * 1000);
        quota.limits[0].resets_at = Some(now + 4 * 60 * 60 * 1000);
        apply_estimate(&mut quota, &mut history, now, None);
        assert!(quota.limits[0].forecast.is_none());
    }

    #[test]
    fn a_just_opened_window_does_not_extrapolate_from_a_minute_of_use() {
        let now = 1_700_000_000_000i64;
        let mut history = QuotaHistory::default();
        let mut quota = sample_quota("claude", vec![("five-hour", 8.0)]);
        quota.limits[0].window_ms = Some(5 * 60 * 60 * 1000);
        // Only one minute in, below the minimum live evidence span even with
        // the known zero-percent reset boundary.
        quota.limits[0].resets_at = Some(now + 5 * 60 * 60 * 1000 - 60 * 1000);
        apply_estimate(&mut quota, &mut history, now, None);
        assert!(quota.limits[0].forecast.is_none());
    }

    #[test]
    fn claude_poll_shares_cooldown_and_recovers_after_rate_limit() {
        let mut poll = ClaudePoll::default();
        let now = 1_700_000_000_000;
        let fresh = || {
            claude_quota_from_payload(&json!({"five_hour": {"utilization": 20.0}}), None, now)
                .unwrap()
        };
        assert_eq!(poll.read(now, || Ok(fresh())).unwrap().source, "reported");
        let cached = poll
            .read(now + 30_000, || panic!("duplicate request"))
            .unwrap();
        assert_eq!(cached.observed_at, Some(now));
        let failed = poll
            .read(now + CLAUDE_POLL_MS, || {
                Err(ClaudeFetchError {
                    message: "Rate limited".into(),
                    retry_after_ms: 300_000,
                })
            })
            .unwrap();
        assert_eq!(failed.source, "reported");
        assert_eq!(failed.limits[0].percent, 20.0);
        assert_eq!(failed.observed_at, Some(now));
        assert!(failed.message.as_deref().unwrap().contains("Rate limited"));
        assert_eq!(poll.retry_at, now + CLAUDE_POLL_MS * 2);
        poll.read(poll.retry_at - 1, || panic!("must honor Retry-After"));
        let recovered = poll
            .read(poll.retry_at, || {
                let mut quota = fresh();
                quota.limits[0].percent = 35.0;
                Ok(quota)
            })
            .unwrap();
        assert_eq!(recovered.limits[0].percent, 35.0);
        assert_eq!(poll.failures, 0);
    }

    #[test]
    fn claude_failures_back_off_even_when_retry_after_is_zero() {
        let mut poll = ClaudePoll::default();
        for expected in [600_000, 1_200_000, 2_400_000, 3_600_000, 3_600_000] {
            let now = poll.retry_at;
            poll.read(now, || Err(ClaudeFetchError::new("Rate limited")));
            assert_eq!(poll.retry_at - now, expected);
        }
        assert_eq!(claude_retry_after_ms("0", 0), 0);
        assert_eq!(claude_retry_after_ms("120", 0), 120_000);
        assert_eq!(claude_retry_after_ms("invalid", 0), 0);
        assert_eq!(claude_retry_after_ms("-1", 0), 0);
        let date = "Wed, 21 Oct 2015 07:28:00 GMT";
        let now = DateTime::parse_from_rfc2822(date)
            .unwrap()
            .timestamp_millis();
        assert_eq!(claude_retry_after_ms(date, now - 60_000), 60_000);
    }

    fn claude_fixture_root() -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("duckweed-claude-quota-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn claude_cache_survives_restart_and_preserves_retry_after_and_observation() {
        let root = claude_fixture_root();
        let path = root.join("quota.json");
        let now = 1_700_000_000_000;
        let mut poll = ClaudePoll::default();
        claude_cached_read(&path, &mut poll, now, || {
            Ok(
                claude_quota_from_payload(&json!({"five_hour": {"utilization": 20.0}}), None, now)
                    .unwrap(),
            )
        })
        .unwrap();
        let mut restarted = ClaudePoll::default();
        let cached = claude_cached_read(&path, &mut restarted, now + 60_000, || {
            panic!("restart bypassed cooldown")
        })
        .unwrap();
        assert_eq!(cached.observed_at, Some(now));
        let failed = claude_cached_read(&path, &mut restarted, now + CLAUDE_POLL_MS, || {
            Err(ClaudeFetchError {
                message: "Rate limited".into(),
                retry_after_ms: 2 * HOUR,
            })
        })
        .unwrap();
        assert_eq!(failed.limits[0].percent, 20.0);
        assert_eq!(failed.observed_at, Some(now));
        let mut another = ClaudePoll::default();
        claude_cached_read(
            &path,
            &mut another,
            now + CLAUDE_POLL_MS + 2 * HOUR - 1,
            || panic!("restarted process ignored Retry-After"),
        );
        assert_eq!(another.retry_at, now + CLAUDE_POLL_MS + 2 * HOUR);
        let mut history = QuotaHistory::default();
        record_samples(&cached, &mut history, now);
        let mut stale = failed;
        apply_estimate(&mut stale, &mut history, now + CLAUDE_POLL_MS, None);
        assert_eq!(
            history.samples.len(),
            1,
            "cached readings cannot invent idle observations"
        );
        assert!(stale.limits[0].forecast.is_none());
        assert!(!path.with_extension("lock").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn claude_concurrent_processes_share_the_persisted_polling_lease() {
        let root = claude_fixture_root();
        let path = root.join("quota.json");
        let other_path = path.clone();
        let now = 1_700_000_000_000;
        let (entered, wait) = mpsc::channel();
        let (release, resume) = mpsc::channel();
        let thread = std::thread::spawn(move || {
            claude_cached_read(&other_path, &mut ClaudePoll::default(), now, || {
                entered.send(()).unwrap();
                resume.recv().unwrap();
                Ok(claude_quota_from_payload(
                    &json!({"five_hour": {"utilization": 23.0}}),
                    None,
                    now,
                )
                .unwrap())
            })
        });
        wait.recv_timeout(Duration::from_secs(5)).unwrap();
        claude_cached_read(&path, &mut ClaudePoll::default(), now, || {
            panic!("overlapping request")
        });
        release.send(()).unwrap();
        assert_eq!(thread.join().unwrap().unwrap().limits[0].percent, 23.0);
        let read = claude_cached_read(&path, &mut ClaudePoll::default(), now + 1000, || {
            panic!("duplicate request")
        })
        .unwrap();
        assert_eq!(read.limits[0].percent, 23.0);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn claude_expired_cached_window_keeps_its_last_value_and_marks_the_reset() {
        let now = 1_700_000_000_000;
        let quota = claude_quota_from_payload(
            &json!({"five_hour":{"utilization":100.0,
            "resets_at": DateTime::from_timestamp_millis(now - 1000).unwrap().to_rfc3339()}}),
            None,
            now - 60_000,
        )
        .unwrap();
        let poll = ClaudePoll {
            quota: Some(quota),
            retry_at: now + CLAUDE_POLL_MS,
            ..Default::default()
        };
        let mut cached = poll.display(now).unwrap();
        assert_eq!(
            cached.limits[0].percent, 100.0,
            "a reset does not report a new balance"
        );
        assert!(cached
            .message
            .as_deref()
            .unwrap()
            .contains("awaiting refresh"));
        apply_estimate(&mut cached, &mut QuotaHistory::default(), now, None);
        assert!(cached.limits[0].forecast.is_none());
    }

    #[test]
    fn claude_cache_fingerprint_separates_signed_out_and_different_credentials() {
        let root = claude_fixture_root();
        let signed_out = claude_cache_path(&root);
        std::fs::create_dir(root.join(".claude")).unwrap();
        let credentials = root.join(".claude/.credentials.json");
        std::fs::write(
            &credentials,
            r#"{"claudeAiOauth":{"refreshToken":"fixture-account-a"}}"#,
        )
        .unwrap();
        let first = claude_cache_path(&root);
        std::fs::write(
            &credentials,
            r#"{"claudeAiOauth":{"refreshToken":"fixture-account-b"}}"#,
        )
        .unwrap();
        assert_ne!(first, claude_cache_path(&root));
        assert_ne!(first, signed_out);
        assert!(!first.to_string_lossy().contains("fixture-account"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn official_antigravity_snapshot_is_independent_of_activity_and_expires() {
        let root = claude_fixture_root();
        let proxy = root.join(".cli-proxy-api");
        std::fs::create_dir_all(&proxy).unwrap();
        let file = proxy.join("antigravity-usage.json");
        let now = Utc::now();
        let data = json!({"id":"agy-cli", "provider":"antigravity","checkedAt":now.to_rfc3339(),
        "windows":[
            {"id":"gemini-5h","label":"Gemini 5h","periodHours":5,"remainingPercent":52.0},
            {"id":"3p-weekly","label":"Claude / GPT Weekly","periodHours":168,"remainingPercent":100.0},
            {"id":"old","label":"Old","periodHours":5,"remainingPercent":80.0,"resetAt":"2020-01-01T00:00:00Z"}
        ]});
        std::fs::write(&file, data.to_string()).unwrap();
        let quotas = build(
            &HashSet::new(),
            &root,
            &root.join("history"),
            None,
            &HashMap::new(),
        );
        assert_eq!(quotas.len(), 1);
        assert_eq!(quotas[0].limits.len(), 2);
        assert_eq!(quotas[0].limits[0].percent, 48.0);
        assert_eq!(quotas[0].limits[1].window_ms, Some(168 * 3_600_000));
        assert!(antigravity_quota(&proxy, now.timestamp_millis() + 600_000).is_none());
        std::fs::write(&file, "null").unwrap();
        assert!(antigravity_quota(&proxy, now.timestamp_millis()).is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn claude_proxy_reads_each_enabled_account_without_a_local_oauth_session() {
        let root = claude_fixture_root();
        let proxy = root.join(".cli-proxy-api");
        std::fs::create_dir_all(proxy.join("auth")).unwrap();
        for name in ["a.json", "b.json", "spent.json", "expired.json"] {
            std::fs::write(
                proxy.join("auth").join(name),
                r#"{"type":"claude","disabled":false}"#,
            )
            .unwrap();
        }
        std::fs::write(proxy.join("priority-status.json"), json!({"accounts": [
            {"id":"a", "name":"a.json", "label":"Account A", "provider":"claude", "checkedAt":"2026-10-02T10:00:00Z",
             "error":"Quota update returned HTTP 429.", "retryAt":"2026-10-02T11:00:00Z",
             "usage":{"five_hour":{"utilization":39.0,"resets_at":"2026-10-02T15:00:00Z"}}},
            {"id":"b", "name":"b.json", "label":"Account B", "provider":"claude", "checkedAt":"2026-10-02T10:05:00Z",
             "windows":[{"id":"seven_day_oauth_apps","remainingPercent":80.0,"resetAt":"2026-10-09T10:00:00Z"}]},
            {"id":"spent", "name":"spent.json", "provider":"claude", "available":false,
             "checkedAt":"2026-10-02T10:05:00Z", "usage":{"seven_day":{"utilization":10.0}}},
            {"id":"expired", "name":"expired.json", "provider":"claude", "reauthRequired":true,
             "checkedAt":"2026-10-02T10:05:00Z", "usage":{"seven_day":{"utilization":10.0}}},
            {"id":"removed", "name":"removed.json", "provider":"claude"}
        ]}).to_string()).unwrap();
        let now = parse_rfc3339_ms("2026-10-02T10:10:00Z").unwrap();
        let quotas = claude_proxy_quotas_at(&root, "http://localhost:8317", now).unwrap();
        assert_eq!(quotas.len(), 2);
        assert!(quotas.iter().all(|q| q.source == "reported"));
        assert_eq!(quotas[0].limits[0].percent, 39.0);
        assert_eq!(quotas[1].limits[0].percent, 20.0);
        assert_ne!(quotas[0].limits[0].id, quotas[1].limits[0].id);
        assert!(quotas[0].message.as_deref().unwrap().contains("429"));
        assert_eq!(
            quotas[0].observed_at,
            parse_rfc3339_ms("2026-10-02T10:00:00Z")
        );
        std::fs::write(proxy.join("auth/a.json"), r#"{"disabled":true}"#).unwrap();
        let remaining = claude_proxy_quotas_at(&root, "http://127.0.0.1:8317", now).unwrap();
        assert_eq!(remaining.len(), 1);
        std::fs::remove_file(proxy.join("auth/b.json")).unwrap();
        let empty = claude_proxy_quotas_at(&root, "http://127.0.0.1:8317", now).unwrap();
        assert!(empty.is_empty());
        assert!(claude_proxy_quotas_at(&root, "https://api.anthropic.com", now).is_none());
        assert_eq!(
            claude_proxy_quotas_at(&root, "https://proxy.example.test", now).unwrap()[0].source,
            "unavailable"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    #[ignore = "requires a signed-in official Antigravity CLI and a running local monitor"]
    fn antigravity_live_monitor_snapshot_is_readable() {
        let home = PathBuf::from(
            std::env::var_os("USERPROFILE")
                .or_else(|| std::env::var_os("HOME"))
                .unwrap(),
        );
        let quota = antigravity_quota(&proxy_home(&home), Utc::now().timestamp_millis()).unwrap();
        assert_eq!(quota.source, "reported");
        assert!(quota
            .limits
            .iter()
            .all(|l| (0.0..=100.0).contains(&l.percent)));
        println!("Read {} official Antigravity limits.", quota.limits.len());
    }

    #[test]
    #[ignore = "read-only smoke check of the installed CLIProxy cache"]
    fn claude_live_proxy_cache_is_readable_without_upstream_requests() {
        let home = PathBuf::from(
            std::env::var_os("USERPROFILE")
                .or_else(|| std::env::var_os("HOME"))
                .unwrap(),
        );
        let quotas = claude_proxy_quotas_at(
            &home,
            "http://127.0.0.1:8317",
            Utc::now().timestamp_millis(),
        )
        .unwrap();
        assert!(!quotas.is_empty());
        assert!(quotas
            .iter()
            .all(|quota| quota.source == "reported" && !quota.limits.is_empty()));
        println!(
            "Read {} enabled Claude account(s) and {} provider windows from the installed cache.",
            quotas.len(),
            quotas.iter().map(|q| q.limits.len()).sum::<usize>()
        );
    }

    #[test]
    fn claude_oauth_usage_becomes_provider_reported_windows() {
        let payload: Value = serde_json::from_str(
            r#"{
                "five_hour":{"utilization":99.0,"resets_at":"2026-07-26T15:49:59.832815+00:00"},
                "seven_day":{"utilization":38.0,"resets_at":"2026-08-02T00:59:59.832837+00:00"},
                "seven_day_opus":null,
                "seven_day_sonnet":{"utilization":12.5,"resets_at":"2026-08-02T00:59:59Z"}
            }"#,
        )
        .unwrap();
        let quota =
            claude_quota_from_payload(&payload, Some("max".into()), 1_700_000_000_000).unwrap();

        assert_eq!(quota.source, "reported");
        assert_eq!(quota.plan.as_deref(), Some("max"));
        assert_eq!(quota.limits.len(), 3);
        assert_eq!(quota.limits[0].label, "5-hour limit");
        assert!((quota.limits[0].percent - 99.0).abs() < 1e-9);
        assert_eq!(quota.limits[1].label, "7-day limit");
        assert_eq!(quota.limits[2].label, "7-day Sonnet");
        assert!(quota.limits.iter().all(|limit| limit.resets_at.is_some()));
    }

    #[test]
    fn credential_expiry_accepts_seconds_or_milliseconds() {
        assert_eq!(epoch_ms(1_785_000_000), 1_785_000_000_000);
        assert_eq!(epoch_ms(1_785_000_000_000), 1_785_000_000_000);
    }

    #[test]
    fn credential_updates_replace_the_file_atomically() {
        let root = std::env::temp_dir().join(format!(
            "duckweed-atomic-credentials-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let path = root.join(".claude/.credentials.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"old credentials").unwrap();

        write_atomically(&path, b"new credentials").unwrap();

        assert_eq!(std::fs::read(&path).unwrap(), b"new credentials");
        let leftovers: Vec<_> = std::fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().contains(".duckweed-"))
            .collect();
        assert!(leftovers.is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn expired_claude_credentials_are_refreshed_before_usage_fetch() {
        // Pure shape check: the refresh path rewrites only the OAuth fields and
        // keeps sibling top-level keys Claude Code may also store here.
        let mut root: Value = serde_json::from_str(
            r#"{
                "other": true,
                "claudeAiOauth": {
                    "accessToken": "old-access",
                    "refreshToken": "old-refresh",
                    "expiresAt": 1,
                    "subscriptionType": "pro",
                    "scopes": ["user:inference"]
                }
            }"#,
        )
        .unwrap();
        let oauth = root
            .get_mut("claudeAiOauth")
            .unwrap()
            .as_object_mut()
            .unwrap();
        oauth.insert("accessToken".into(), Value::String("new-access".into()));
        oauth.insert("refreshToken".into(), Value::String("new-refresh".into()));
        oauth.insert("expiresAt".into(), Value::from(1_800_000_000_000i64));
        assert_eq!(root.get("other"), Some(&Value::Bool(true)));
        assert_eq!(
            root.pointer("/claudeAiOauth/accessToken")
                .and_then(Value::as_str),
            Some("new-access")
        );
        assert_eq!(
            root.pointer("/claudeAiOauth/refreshToken")
                .and_then(Value::as_str),
            Some("new-refresh")
        );
        assert_eq!(
            root.pointer("/claudeAiOauth/subscriptionType")
                .and_then(Value::as_str),
            Some("pro")
        );
    }

    #[test]
    fn codex_rate_limits_are_read_from_the_newest_session_tail() {
        let root = std::env::temp_dir().join(format!("duckweed-quota-{}", std::process::id()));
        let dir = root.join(".codex/sessions/2026/07/26");
        std::fs::create_dir_all(&dir).unwrap();

        let stale = r#"{"timestamp":"2026-07-26T10:00:00.000Z","type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":{"primary":{"used_percent":12.0,"window_minutes":10080,"resets_at":1785621051},"secondary":null,"plan_type":"plus"}}}"#;
        let fresh = r#"{"timestamp":"2026-07-26T14:12:32.599Z","type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":{"primary":{"used_percent":47.0,"window_minutes":10080,"resets_at":1785621051},"secondary":{"used_percent":9.0,"window_minutes":300,"resets_at":1785600000},"plan_type":"plus"}}}"#;
        std::fs::write(
            dir.join("rollout-2026-07-26T11-12-24-abc.jsonl"),
            format!("{stale}\n{fresh}\n"),
        )
        .unwrap();

        let quota = reported_for("codex", &root).expect("codex quota");
        assert_eq!(quota.source, "reported");
        assert_eq!(quota.plan.as_deref(), Some("plus"));
        assert_eq!(quota.limits.len(), 2);
        assert_eq!(quota.limits[0].label, "7-day limit");
        assert!((quota.limits[0].percent - 47.0).abs() < 1e-9);
        assert_eq!(quota.limits[0].resets_at, Some(1785621051 * 1000));
        assert_eq!(quota.limits[1].label, "5-hour limit");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn codex_live_account_read_keeps_default_and_model_pools_separate() {
        let result = json!({
            "rateLimits": {
                "limitId": "codex",
                "limitName": null,
                "primary": {
                    "usedPercent": 50,
                    "windowDurationMins": 10080,
                    "resetsAt": 1787824021i64
                },
                "secondary": null,
                "planType": "pro"
            },
            "rateLimitsByLimitId": {
                "codex_bengalfox": {
                    "limitId": "codex_bengalfox",
                    "limitName": "GPT-5.3-Codex-Spark",
                    "primary": {
                        "usedPercent": 12,
                        "windowDurationMins": 300,
                        "resetsAt": 1787501927i64
                    },
                    "secondary": {
                        "usedPercent": 30,
                        "windowDurationMins": 10080,
                        "resetsAt": 1787963324i64
                    },
                    "planType": "pro"
                },
                "codex": {
                    "limitId": "codex",
                    "limitName": null,
                    "primary": {
                        "usedPercent": 50,
                        "windowDurationMins": 10080,
                        "resetsAt": 1787824021i64
                    },
                    "secondary": null,
                    "planType": "pro"
                }
            }
        });

        let buckets = codex_buckets_from_live_result(&result);
        assert_eq!(buckets.len(), 2);
        assert_eq!(buckets[0]["limit_id"], "codex");
        assert_eq!(buckets[1]["limit_id"], "codex_bengalfox");

        let quota = codex_quota_from_buckets(Some(1787486400000), &buckets)
            .expect("multi-bucket Codex quota");
        assert_eq!(quota.plan.as_deref(), Some("pro"));
        assert_eq!(quota.limits.len(), 3);
        assert_eq!(quota.limits[0].id, "codex:primary:10080");
        assert_eq!(quota.limits[0].label, "Codex | 7-day limit");
        assert!((quota.limits[0].percent - 50.0).abs() < f64::EPSILON);
        assert_eq!(quota.limits[1].id, "codex_bengalfox:primary:300");
        assert_eq!(quota.limits[1].label, "GPT-5.3-Codex-Spark | 5-hour limit");
        assert!((quota.limits[1].percent - 12.0).abs() < f64::EPSILON);
        assert_eq!(quota.limits[2].id, "codex_bengalfox:secondary:10080");
        assert_eq!(quota.limits[2].label, "GPT-5.3-Codex-Spark | 7-day limit");
        assert!((quota.limits[2].percent - 30.0).abs() < f64::EPSILON);
    }

    #[test]
    fn codex_forecast_discards_history_from_the_old_ambiguous_pool_ids() {
        let now = 1_787_502_400_000i64;
        let result = json!({
            "rateLimitsByLimitId": {
                "codex": {
                    "limitId": "codex",
                    "limitName": null,
                    "primary": {
                        "usedPercent": 51,
                        "windowDurationMins": 10080,
                        "resetsAt": now / 1000 + 4 * 24 * 60 * 60
                    },
                    "secondary": null,
                    "planType": "pro"
                },
                "codex_bengalfox": {
                    "limitId": "codex_bengalfox",
                    "limitName": "GPT-5.3-Codex-Spark",
                    "primary": {
                        "usedPercent": 0,
                        "windowDurationMins": 300,
                        "resetsAt": now / 1000 + 5 * 60 * 60
                    },
                    "secondary": {
                        "usedPercent": 30,
                        "windowDurationMins": 10080,
                        "resetsAt": now / 1000 + 5 * 24 * 60 * 60
                    },
                    "planType": "pro"
                }
            }
        });
        let buckets = codex_buckets_from_live_result(&result);
        let mut quota = codex_quota_from_buckets(Some(now), &buckets).expect("Codex quota");
        let mut history = QuotaHistory {
            samples: vec![
                QuotaSample {
                    at: now - 3 * HOUR,
                    agent: "codex".into(),
                    limit_id: "primary".into(),
                    percent: 50.0,
                },
                QuotaSample {
                    at: now - 2 * HOUR,
                    agent: "codex".into(),
                    limit_id: "primary".into(),
                    percent: 10.0,
                },
                QuotaSample {
                    at: now - HOUR,
                    agent: "codex".into(),
                    limit_id: "primary".into(),
                    percent: 11.0,
                },
                QuotaSample {
                    at: now - 30 * 60 * 1000,
                    agent: "codex".into(),
                    limit_id: "primary".into(),
                    percent: 50.0,
                },
            ],
        };

        apply_estimate(&mut quota, &mut history, now, None);

        assert!(history
            .samples
            .iter()
            .all(|sample| sample.limit_id != "primary"));
        assert_eq!(quota.limits[0].id, "codex:primary:10080");
        assert_ne!(
            quota.limits[0]
                .forecast
                .as_ref()
                .map(|forecast| forecast.basis.as_str()),
            Some("recent")
        );
        assert_eq!(quota.limits[1].id, "codex_bengalfox:primary:300");
        assert_eq!(quota.limits[2].id, "codex_bengalfox:secondary:10080");
    }

    #[test]
    #[ignore = "queries the locally installed Codex CLI account"]
    fn codex_live_account_read_returns_current_provider_pools() {
        let (_, buckets) = live_codex_rate_limits().expect("live Codex rate limits");
        assert!(buckets
            .iter()
            .any(|bucket| { bucket.get("limit_id").and_then(Value::as_str) == Some("codex") }));

        let quota = codex_quota_from_buckets(None, &buckets).expect("live Codex quota");
        assert!(!quota.limits.is_empty());
        for limit in quota.limits {
            eprintln!("{}: {:.0}% used", limit.label, limit.percent);
        }
    }

    #[test]
    fn codex_skips_exhausted_null_limits_and_uses_prior_session() {
        // After the account hits its ceiling, Codex still appends rate_limits
        // events but with primary/secondary null. The card must keep the last
        // usable reading (often 100%) instead of saying limits are unavailable.
        let root =
            std::env::temp_dir().join(format!("duckweed-quota-exhausted-{}", std::process::id()));
        let dir = root.join(".codex/sessions/2026/07/26");
        std::fs::create_dir_all(&dir).unwrap();

        let usable = r#"{"timestamp":"2026-07-26T19:31:05.778Z","type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":{"primary":{"used_percent":100.0,"window_minutes":10080,"resets_at":1785621051},"secondary":null,"plan_type":"plus"}}}"#;
        let empty = r#"{"timestamp":"2026-07-26T19:33:19.492Z","type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":{"limit_id":"premium","limit_name":null,"primary":null,"secondary":null,"credits":{"has_credits":false,"unlimited":false,"balance":"0"},"individual_limit":null,"spend_control_reached":null,"plan_type":null,"rate_limit_reached_type":null}}}"#;

        let older = dir.join("rollout-2026-07-26T16-25-35-older.jsonl");
        let newer = dir.join("rollout-2026-07-26T16-33-03-newer.jsonl");
        std::fs::write(&older, format!("{usable}\n")).unwrap();
        // Ensure the empty session is newer by mtime.
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(&newer, format!("{empty}\n")).unwrap();

        let quota = reported_for("codex", &root).expect("codex quota from prior session");
        assert_eq!(quota.source, "reported");
        assert_eq!(quota.plan.as_deref(), Some("plus"));
        assert_eq!(quota.limits.len(), 1);
        assert!((quota.limits[0].percent - 100.0).abs() < 1e-9);
        assert_eq!(quota.limits[0].label, "7-day limit");
        assert_eq!(quota.limits[0].resets_at, Some(1785621051 * 1000));

        // Prefer-path: even when the index hands us the empty newest file,
        // fall back across sessions.
        let quota = reported_for_with_codex_session("codex", &root, Some(&newer))
            .expect("fallback from hinted empty session");
        assert!((quota.limits[0].percent - 100.0).abs() < 1e-9);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn codex_skips_empty_rate_limits_in_the_same_session_tail() {
        let root = std::env::temp_dir().join(format!(
            "duckweed-quota-same-session-{}",
            std::process::id()
        ));
        let dir = root.join(".codex/sessions/2026/07/26");
        std::fs::create_dir_all(&dir).unwrap();

        let usable = r#"{"timestamp":"2026-07-26T19:30:00.000Z","type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":{"primary":{"used_percent":88.0,"window_minutes":300,"resets_at":1785600000},"secondary":null,"plan_type":"plus"}}}"#;
        let empty = r#"{"timestamp":"2026-07-26T19:33:00.000Z","type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":{"primary":null,"secondary":null,"plan_type":null}}}"#;
        std::fs::write(
            dir.join("rollout-same.jsonl"),
            format!("{usable}\n{empty}\n"),
        )
        .unwrap();

        let quota = reported_for("codex", &root).expect("codex quota");
        assert_eq!(quota.limits.len(), 1);
        assert!((quota.limits[0].percent - 88.0).abs() < 1e-9);
        assert_eq!(quota.limits[0].label, "5-hour limit");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn codex_uses_shared_pool_instead_of_a_model_specific_pool() {
        let root =
            std::env::temp_dir().join(format!("duckweed-quota-model-pool-{}", std::process::id()));
        let dir = root.join(".codex/sessions/2026/08/16");
        std::fs::create_dir_all(&dir).unwrap();

        let shared = r#"{"timestamp":"2026-08-16T23:04:19.626Z","type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":{"limit_id":"codex","limit_name":null,"primary":{"used_percent":54.0,"window_minutes":10080,"resets_at":1787523553},"secondary":null,"plan_type":"pro"}}}"#;
        let spark = r#"{"timestamp":"2026-08-16T23:05:00.000Z","type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":{"limit_id":"codex_bengalfox","limit_name":"GPT-5.3-Codex-Spark","primary":{"used_percent":0.0,"window_minutes":10080,"resets_at":1787523553},"secondary":null,"plan_type":"pro"}}}"#;

        let shared_session = dir.join("rollout-shared.jsonl");
        let spark_session = dir.join("rollout-spark.jsonl");
        std::fs::write(&shared_session, format!("{shared}\n")).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(&spark_session, format!("{spark}\n")).unwrap();

        let quota = reported_for_with_codex_session("codex", &root, Some(&spark_session))
            .expect("shared Codex quota");
        assert_eq!(quota.plan.as_deref(), Some("pro"));
        assert_eq!(quota.limits.len(), 1);
        assert!((quota.limits[0].percent - 54.0).abs() < f64::EPSILON);
        assert_eq!(quota.limits[0].label, "7-day limit");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn grok_credit_snapshot_is_provider_reported() {
        let root = std::env::temp_dir().join(format!("duckweed-grok-quota-{}", std::process::id()));
        let dir = root.join(".grok/logs");
        std::fs::create_dir_all(&dir).unwrap();
        let line = r#"{"ts":"2026-07-26T15:17:55.732Z","msg":"billing: fetched credits config","ctx":{"config":{"creditUsagePercent":14.0,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY","start":"2026-07-23T11:57:58.252814+00:00","end":"2026-07-30T11:57:58.252814+00:00"}},"subscriptionTier":"SuperGrok"}}"#;
        std::fs::write(dir.join("unified.jsonl"), format!("{line}\n")).unwrap();

        let now = parse_rfc3339_ms("2026-07-29T12:00:00Z").unwrap();
        let quota = grok_quota_at(&root, now).expect("grok quota");
        assert_eq!(quota.source, "reported");
        assert_eq!(quota.plan.as_deref(), Some("SuperGrok"));
        assert_eq!(quota.limits[0].label, "Weekly credit limit");
        assert!((quota.limits[0].percent - 14.0).abs() < 1e-9);
        assert!(quota.limits[0].resets_at.is_some());
        assert!(quota.message.is_none());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn grok_credit_snapshot_survives_large_newer_log_tail() {
        let root =
            std::env::temp_dir().join(format!("duckweed-grok-large-tail-{}", std::process::id()));
        let dir = root.join(".grok/logs");
        std::fs::create_dir_all(&dir).unwrap();
        let snapshot = r#"{"ts":"2026-07-30T14:07:38.871Z","msg":"billing: fetched credits config","ctx":{"config":{"creditUsagePercent":5.0,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY","start":"2026-07-30T11:57:58.252814+00:00","end":"2026-08-06T11:57:58.252814+00:00"}},"subscriptionTier":"SuperGrok"}}"#;
        let noise = format!(
            "{{\"msg\":\"diagnostic\",\"padding\":\"{}\"}}\n",
            "x".repeat(1024)
        );
        let mut log = std::fs::File::create(dir.join("unified.jsonl")).unwrap();
        writeln!(log, "{snapshot}").unwrap();
        for _ in 0..1200 {
            log.write_all(noise.as_bytes()).unwrap();
        }
        drop(log);

        let now = parse_rfc3339_ms("2026-07-31T12:00:00Z").unwrap();
        let quota = grok_quota_at(&root, now).expect("snapshot before a tail larger than 1 MiB");

        assert_eq!(quota.plan.as_deref(), Some("SuperGrok"));
        assert!((quota.limits[0].percent - 5.0).abs() < f64::EPSILON);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn grok_expired_snapshot_rolls_into_the_new_period() {
        let root = std::env::temp_dir().join(format!("duckweed-grok-reset-{}", std::process::id()));
        let dir = root.join(".grok/logs");
        std::fs::create_dir_all(&dir).unwrap();
        let line = r#"{"ts":"2026-07-29T21:10:24.962Z","msg":"billing: fetched credits config","ctx":{"config":{"creditUsagePercent":61.0,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY","start":"2026-07-23T11:57:58.252814+00:00","end":"2026-07-30T11:57:58.252814+00:00"}},"subscriptionTier":"SuperGrok"}}"#;
        std::fs::write(dir.join("unified.jsonl"), format!("{line}\n")).unwrap();

        let now = parse_rfc3339_ms("2026-07-30T14:00:00Z").unwrap();
        let quota = grok_quota_at(&root, now).expect("grok quota");
        let limit = &quota.limits[0];

        assert!((limit.percent - 0.0).abs() < f64::EPSILON);
        assert_eq!(
            limit.resets_at,
            parse_rfc3339_ms("2026-08-06T11:57:58.252814Z")
        );
        assert_eq!(limit.window_ms, Some(7 * 24 * 60 * 60 * 1000));
        assert!(quota
            .message
            .as_deref()
            .is_some_and(|message| message.contains("new period")));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn grok_omitted_zero_percent_is_still_a_snapshot() {
        let root = std::env::temp_dir().join(format!(
            "duckweed-grok-omitted-percent-{}",
            std::process::id()
        ));
        let dir = root.join(".grok/logs");
        std::fs::create_dir_all(&dir).unwrap();
        // After a reset Grok writes the new window and drops creditUsagePercent
        // (proto3 omits 0). That must still produce a meter, not "unavailable".
        let line = r#"{"ts":"2026-08-13T12:53:28.124Z","msg":"billing: fetched credits config","ctx":{"config":{"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY","start":"2026-08-13T11:57:58.252814+00:00","end":"2026-08-20T11:57:58.252814+00:00"},"onDemandCap":{"val":0},"onDemandUsed":{"val":0},"prepaidBalance":{"val":0},"isUnifiedBillingUser":true,"billingPeriodStart":"2026-08-13T11:57:58.252814+00:00","billingPeriodEnd":"2026-08-20T11:57:58.252814+00:00","historyLen":0},"subscriptionTier":"SuperGrok"}}"#;
        std::fs::write(dir.join("unified.jsonl"), format!("{line}\n")).unwrap();

        let now = parse_rfc3339_ms("2026-08-13T13:00:00Z").unwrap();
        let quota = grok_quota_at(&root, now).expect("grok quota");
        let limit = &quota.limits[0];

        assert_eq!(quota.source, "reported");
        assert_eq!(quota.plan.as_deref(), Some("SuperGrok"));
        assert_eq!(limit.label, "Weekly credit limit");
        assert!((limit.percent - 0.0).abs() < f64::EPSILON);
        assert_eq!(
            limit.resets_at,
            parse_rfc3339_ms("2026-08-20T11:57:58.252814Z")
        );
        assert!(quota.message.is_none());

        let _ = std::fs::remove_dir_all(&root);
    }
}
