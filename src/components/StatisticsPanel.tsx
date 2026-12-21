import { memo, useEffect, useMemo, useReducer, useState } from "react";
import { threadModel } from "../hooks/useStatistics";
import { AGENTS } from "../lib/agents/catalog";
import { shortModelLabel } from "../lib/agents/types";
import { formatUsageDuration as duration } from "../lib/dailyUsage";
import { modelKey, NO_MODEL, statistics } from "../lib/statistics";
import { breakdown, summarizeActivity, type ActivityDay, type Lab } from "../lib/statisticsSummary";
import type { Tab } from "../lib/types";
import { AgentProviderIcon } from "./agent/AgentProviderIcon";
import { ThreadIcon } from "./ThreadIcon";
import "./StatisticsPanel.css";

const dateLabel = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short" });
const count = new Intl.NumberFormat("en-US").format;
const dateOf = (key: string) => new Date(key + "T12:00:00");
const labColor = (lab: Lab) => lab === "other" ? "var(--text-faint)" : AGENTS[lab].accent;
const labNames: Record<Lab, string> = {
  claude: "Anthropic", codex: "OpenAI", grok: "xAI", antigravity: "Google",
  opencode: "OpenCode", cursor: "Cursor", other: "Other",
};
const metrics = [
  { key: "threads", name: "Threads", icon: "threads", hint: "New and resumed project threads, by first reported model" },
  { key: "turns", name: "Agent turns", icon: "commands", hint: "Work started by agents, by model at turn start" },
  { key: "focusedMs", name: "Focus time", icon: "clock", hint: "Time with Duckweed visible and in focus" },
] as const;
type Metric = typeof metrics[number]["key"];
type Summary = ReturnType<typeof summarizeActivity>;
type Breakdown = ReturnType<typeof breakdown>;

function LabIcon({ lab }: { lab: Lab }) {
  return lab === "other" ? <ThreadIcon name="terminal" /> : <AgentProviderIcon agent={lab} />;
}

function DailyChart({ days, metric, data, dates }: {
  days: ActivityDay[]; metric: Metric; data: Breakdown; dates: string;
}) {
  const [hover, setHover] = useState<string>();
  const focus = metric === "focusedMs";
  const format = focus ? duration : count;
  const max = Math.max(...days.map(day => day[metric]));
  const columns = useMemo(() => days.map((day, i) => {
    const date = dateOf(day.date);
    const label = dateLabel.format(date);
    const tick = days.length === 7 ? weekday.format(date)
      : days.length === 14 || i % 5 === 0 || i === days.length - 1 ? date.getDate() : "";
    const amounts = data.daily[i];
    return { day, label, tick, amounts };
  }), [days, data]);
  const picked = columns.find(c => c.day.date === hover);
  const peak = columns.find(c => c.day[metric] === max)!;
  const unit = metrics.find(m => m.key === metric)!.name.toLowerCase();
  const valueLabel = (n: number) => format(n) + " " + (!focus && n === 1 ? unit.slice(0, -1) : unit);
  return <>
    <div className="statistics-plot" data-days={days.length} onPointerLeave={() => setHover(undefined)}>
      {columns.map(({ day, tick, label, amounts }) => {
        const n = day[metric];
        const detail = focus ? "" : [...amounts].map(([lab, value]) => labNames[lab] + " " + count(value)).join(", ");
        const height = n ? Math.max(3, n / max * 100) + "%" : 0;
        return <button key={day.date} type="button" aria-label={[label, valueLabel(n), detail].filter(Boolean).join(", ")}
          className={picked?.day === day ? "is-picked" : ""}
          onPointerEnter={() => setHover(day.date)} onFocus={() => setHover(day.date)}
          onBlur={() => setHover(undefined)} onClick={() => setHover(day.date)}>
          <span className="statistics-stack" style={{ height }}>
            {focus ? <i style={{ background: "var(--accent)", flex: 1 }} /> : data.labs.map(([lab]) =>
              amounts.has(lab) && <i key={lab} style={{ background: labColor(lab), flex: amounts.get(lab) }} />)}
          </span>
          {n > 0 && <b style={{ bottom: height }}>{format(n)}</b>}
          <small>{tick}</small>
        </button>;
      })}
      {!max && <span className="statistics-blank">No {unit} yet</span>}
    </div>
    <div className="statistics-legend">
      <span>{picked ? picked.label : dates}
        {picked && !focus && <b>{valueLabel(picked.day[metric])}</b>}
      </span>
      {focus && max > 0 && <span><ThreadIcon name="clock" />
        {!picked && "Peak · " + peak.label}<b>{duration(picked ? picked.day.focusedMs : max)}</b>
      </span>}
      {!focus && data.labs.map(([lab, n]) => <span key={lab} title={labNames[lab]}>
        <LabIcon lab={lab} /><span>{labNames[lab]}</span><b>{count(picked ? picked.amounts.get(lab) ?? 0 : n)}</b>
      </span>)}
    </div>
  </>;
}

function ModelMix({ data }: { data: Breakdown }) {
  if (!data.total) return <p className="statistics-empty">No models to show</p>;
  let offset = 0;
  const slices = data.labs.map(([lab, n]) => {
    const start = offset;
    offset += n / data.total * 100;
    return labColor(lab) + " " + start + "% " + offset + "%";
  });
  const [leader, n] = data.labs[0];
  const share = Math.round(n / data.total * 100) + "%";
  const labels = data.rows.map(row => shortModelLabel(row.model) || row.model);
  const duplicates = new Set<string>();
  const seen = new Set<string>();
  for (const label of labels) {
    if (seen.has(label)) duplicates.add(label);
    seen.add(label);
  }
  return <div className="statistics-mix">
    <div className="statistics-ring" style={{ background: "conic-gradient(" + slices.join(",") + ")" }}
      role="img" aria-label={data.labs.map(([lab, value]) => labNames[lab] + " " + count(value)).join(", ")}
      title={labNames[leader] + " · " + share}>
      <div><LabIcon lab={leader} /><strong>{share}</strong></div>
    </div>
    <ol>
      {data.rows.map(({ model, n, lab }, i) => {
        const pct = 100 * n / data.total;
        const label = duplicates.has(labels[i]) ? model : labels[i];
        return <li key={model} title={model}>
          <LabIcon lab={lab} />
          <span>{model === NO_MODEL ? "Unreported" : label}</span>
          <b>{count(n)}</b><small>{pct < 1 ? "<1" : Math.round(pct)}%</small>
          <div><i style={{ width: pct + "%", background: labColor(lab) }} /></div>
        </li>;
      })}
    </ol>
  </div>;
}

function FocusHours({ summary }: { summary: Summary }) {
  const [hover, setHover] = useState<number>();
  const { hours, active, average, longest } = summary;
  const max = Math.max(...hours);
  const picked = hover ?? hours.indexOf(max);
  const hourLabel = (h: number) => String(h % 24).padStart(2, "0") + ":00";
  const label = (h: number) => hourLabel(h) + " – " + hourLabel(h + 1) + " · " + duration(hours[h]);
  return <section className="statistics-card statistics-focus">
    <div className="statistics-row">
      <h2 title="Local time, based on days with hourly tracking">Focus by hour</h2>
      {max > 0 && <span title={hover == null ? "Peak hour in local time" : "Local time"}>{label(picked)}</span>}
    </div>
    <div className="statistics-hours" onPointerLeave={() => setHover(undefined)}>
      {hours.map((ms, h) => <button type="button" key={h} aria-label={label(h)}
        className={ms ? "has-focus" : ""}
        onPointerEnter={() => setHover(h)} onFocus={() => setHover(h)}
        onBlur={() => setHover(undefined)} onClick={() => setHover(h)}>
        <i style={{ height: ms ? Math.max(5, 100 * ms / max) + "%" : "3px",
          opacity: ms && picked !== h ? .32 + .36 * ms / max : 1 }} />
        {h % 6 === 0 && <small>{hourLabel(h)}</small>}
      </button>)}
      {!max && <span className="statistics-blank">No hourly data yet</span>}
    </div>
    <dl>
      <div><dt>Active days</dt><dd>{active}</dd></div>
      <div title="Longest run of active days in this range"><dt>Best streak</dt><dd>{longest}d</dd></div>
      <div title="Average focus time per active day"><dt>Avg. focus</dt><dd>{duration(average)}</dd></div>
    </dl>
  </section>;
}

export const StatisticsPanel = memo(function StatisticsPanel({ tabs, active }: { tabs: Tab[]; active: boolean }) {
  const [range, setRange] = useState(7);
  const [metric, setMetric] = useState<Metric>();
  const [mixChoice, setMix] = useState<"threads" | "turns" | "live">();
  const [, refresh] = useReducer(n => n + 1, 0);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(refresh, 15_000);
    return () => window.clearInterval(timer);
  }, [active]);
  if (!active) return null;

  const days = statistics().range(range);
  const dates = dateLabel.format(dateOf(days[0].date)) + " – " + dateLabel.format(dateOf(days[range - 1].date));
  const summary = summarizeActivity(days);
  const selected = metric ?? (summary.threads ? "threads" : summary.turns ? "turns" : "focusedMs");
  const mix = mixChoice ?? (selected === "turns" ? "turns" : "threads");
  const threads = breakdown(days.map(day => day.models));
  const turns = breakdown(days.map(day => day.turnsByModel));
  const open = tabs.filter(tab => tab.project);
  let modelData = mix === "turns" ? turns : threads;
  if (mix === "live") {
    const live: Record<string, number> = Object.create(null);
    for (const tab of open) {
      const id = modelKey(threadModel(tab));
      live[id] = (live[id] ?? 0) + 1;
    }
    modelData = breakdown([live]);
  }

  return <div className="statistics">
    <header className="settings-content-header statistics-row">
      <h1>Statistics</h1>
      <div className="statistics-switch" role="group" aria-label="Date range">
        {[7, 14, 30].map(n => <button key={n} type="button" aria-pressed={range === n}
          onClick={() => setRange(n)}>{n} days</button>)}
      </div>
    </header>
    <section className="statistics-card statistics-activity" aria-label="Daily activity">
      <div className="statistics-metrics" role="group" aria-label="Daily metric">
        {metrics.map(({ key, name, icon, hint }) => <button type="button" key={key} title={hint}
          aria-pressed={key === selected} onClick={() => {
            setMetric(key);
            if (key !== "focusedMs") setMix(key);
          }}>
          <span><ThreadIcon name={icon} />{name}</span>
          <strong>{key === "focusedMs" ? duration(summary[key]) : count(summary[key])}</strong>
        </button>)}
      </div>
      <DailyChart days={days} metric={selected} data={selected === "turns" ? turns : threads} dates={dates} />
    </section>
    <div className="statistics-bottom">
      <section className="statistics-card statistics-models">
        <div className="statistics-row">
          <h2>Models</h2>
          <div className="statistics-switch" role="group" aria-label="Model breakdown">
            {(["threads", "turns", "live"] as const).map(key => <button type="button" key={key}
              aria-pressed={mix === key} onClick={() => setMix(key)}>
              {key === "threads" ? "Threads" : key === "turns" ? "Turns" : "Open now (" + open.length + ")"}
            </button>)}
          </div>
        </div>
        <ModelMix data={modelData} />
      </section>
      <FocusHours summary={summary} />
    </div>
  </div>;
});
