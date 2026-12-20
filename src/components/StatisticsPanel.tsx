import { useEffect, useReducer, useState } from "react";
import { threadModel } from "../hooks/useStatistics";
import { formatUsageDuration } from "../lib/dailyUsage";
import { modelKey, statistics } from "../lib/statistics";
import type { Tab } from "../lib/types";
import "./StatisticsPanel.css";

const dateLabel = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short" });
const count = new Intl.NumberFormat("en-US").format;
const dateOf = (key: string) => new Date(key + "T12:00:00");

function ModelCounts({ models }: { models: Map<string, number> }) {
  const rows = [...models].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  const total = rows.reduce((sum, [, n]) => sum + n, 0);
  if (!total) return <p className="statistics-note">Open a thread in a project to see its model here.</p>;
  return <ol className="statistics-models">
    {rows.map(([name, n]) => <li key={name}>
      <span title={name}>{name}</span>
      <div aria-hidden="true"><i style={{ width: (100 * n / total) + "%" }} /></div>
      <strong>{count(n)}</strong>
      <small>{Math.round(100 * n / total)}%</small>
    </li>)}
  </ol>;
}

export function StatisticsPanel({ tabs, active }: { tabs: Tab[]; active: boolean }) {
  const [range, setRange] = useState(7);
  const [highlight, setHighlight] = useState<string>();
  const [live, setLive] = useState(false);
  const [, refresh] = useReducer(n => n + 1, 0);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(refresh, 15_000);
    return () => window.clearInterval(timer);
  }, [active]);
  const days = statistics().range(range);
  const today = days[days.length - 1];
  const picked = days.find(day => day.date === highlight) ?? today;
  const maxThreads = Math.max(1, ...days.map(d => d.threads));
  const maxTime = Math.max(1, ...days.map(d => d.focusedMs));
  const opened = days.reduce((n, d) => n + d.threads, 0);
  const focused = days.reduce((n, d) => n + d.focusedMs, 0);
  const models = new Map<string, number>();
  const open = tabs.filter(tab => tab.project);
  if (live) {
    for (const tab of open) {
      const name = modelKey(threadModel(tab));
      models.set(name, (models.get(name) ?? 0) + 1);
    }
  } else {
    for (const day of days) for (const [name, n] of Object.entries(day.models)) {
      models.set(name, (models.get(name) ?? 0) + n);
    }
  }
  const label = (day: typeof today) => [
    day === today ? "Today" : dateLabel.format(dateOf(day.date)),
    count(day.threads) + (day.threads === 1 ? " thread" : " threads"),
    formatUsageDuration(day.focusedMs) + " focused",
  ].join(" · ");

  return <div className="statistics">
    <div className="statistics-row">
      <span>{dateLabel.format(dateOf(days[0].date))} to {dateLabel.format(dateOf(today.date))}</span>
      <div className="statistics-switch" role="group" aria-label="Date range">
        {[7, 14, 30].map(n => <button key={n} type="button" aria-pressed={n === range}
          onClick={() => { setRange(n); setHighlight(undefined); }}>{n} days</button>)}
      </div>
    </div>
    <section className="statistics-chart" aria-label="Daily activity">
      <div className="statistics-totals">
        <div><span>Threads opened</span><strong>{count(opened)}</strong></div>
        <div><span>Focused time</span><strong>{formatUsageDuration(focused)}</strong></div>
        <div><span>Active days</span><strong>{days.filter(d => d.threads || d.focusedMs).length}<small> / {range}</small></strong></div>
      </div>
      <div className="statistics-days" onPointerLeave={() => setHighlight(undefined)}>
        {days.map((day, i) => {
          const date = dateOf(day.date);
          const tick = range === 7 ? weekday.format(date) : range === 14 || i % 5 === 0 || day === today ? date.getDate() : "";
          return <button type="button" key={day.date} aria-label={label(day)}
            className={picked === day ? "is-picked" : ""}
            onPointerEnter={() => setHighlight(day.date)}
            onFocus={() => setHighlight(day.date)} onBlur={() => setHighlight(undefined)}
            onClick={() => setHighlight(day.date)}>
            <span><i style={{ height: day.threads ? Math.max(3, day.threads / maxThreads * 100) + "%" : 0 }} /></span>
            <span><i style={{ height: day.focusedMs ? Math.max(3, day.focusedMs / maxTime * 100) + "%" : 0 }} /></span>
            <small>{tick}</small>
          </button>;
        })}
      </div>
      <div className="statistics-detail">{label(picked)}</div>
    </section>
    <div className="statistics-row">
      <h2>Threads by model</h2>
      <div className="statistics-switch" role="group" aria-label="Model breakdown">
        <button type="button" aria-pressed={!live} onClick={() => setLive(false)}>Last {range} days</button>
        <button type="button" aria-pressed={live} onClick={() => setLive(true)}>Open now ({open.length})</button>
      </div>
    </div>
    <ModelCounts models={models} />
    <p className="statistics-note">
      {live ? "Current model for each open project thread, including sleeping threads." :
        "Each new or resumed thread counts once, under its first reported model. Restoring the workspace adds nothing."}
      {" "}Focused time counts while this window is visible and in focus. Statistics stay on this device for 30 days.
    </p>
  </div>;
}
