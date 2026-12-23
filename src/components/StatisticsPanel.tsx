import { memo, useEffect, useMemo, useReducer, useState } from "react";
import { threadModel } from "../hooks/useStatistics";
import { AGENTS } from "../lib/agents/catalog";
import { shortModelLabel } from "../lib/agents/types";
import { formatUsageDuration as duration } from "../lib/dailyUsage";
import { modelKey, NO_MODEL, statistics, type StatisticsRange } from "../lib/statistics";
import { activityColumns, breakdown, summarizeActivity, type ActivityDay, type Lab } from "../lib/statisticsSummary";
import type { Tab } from "../lib/types";
import { AgentProviderIcon } from "./agent/AgentProviderIcon";
import { ThreadIcon } from "./ThreadIcon";
import "./StatisticsPanel.css";

const dateLabel = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const fullDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });
const monthLabel = new Intl.DateTimeFormat("en-US", { month: "short" });
const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short" });
const decimal = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format;
const hourLabel = (h: number) => String(h % 24).padStart(2, "0") + ":00";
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

function ActivityChart({ days, metric, data }: {
  days: ActivityDay[]; metric: Metric; data: Breakdown;
}) {
  const [hover, setHover] = useState<string>();
  const focus = metric === "focusedMs";
  const format = focus ? duration : count;
  const { columns, unit } = useMemo(() => activityColumns(days, metric, data.daily), [days, metric, data]);
  const max = Math.max(...columns.map(c => c.value));
  const picked = columns.find(c => c.start === hover);
  const peak = columns.find(c => c.value === max)!;
  const name = metrics.find(m => m.key === metric)!.name.toLowerCase();
  const valueLabel = (n: number) => format(n) + " " + (!focus && n === 1 ? name.slice(0, -1) : name);
  const first = columns[0].start;
  const last = columns[columns.length - 1].end;
  const multiYear = first.slice(0, 4) !== last.slice(0, 4);
  const fmt = multiYear ? fullDate : dateLabel;
  const label = (c: typeof columns[number]) => c.start === c.end
    ? fmt.format(dateOf(c.start)) : fmt.formatRange(dateOf(c.start), dateOf(c.end));
  const tick = (start: string, i: number) => {
    const date = dateOf(start);
    if (unit === "day" && columns.length === 7) return weekday.format(date);
    if (unit === "day") return date.getDate();
    if (i % Math.ceil(columns.length / 4)) return "";
    if (unit === "year") return date.getFullYear();
    if (unit === "month") return monthLabel.format(date) + (multiYear ? " '" + start.slice(2, 4) : "");
    return dateLabel.format(date);
  };
  return <>
    <div className="statistics-plot" data-dense={columns.length > 14} data-medium={columns.length > 7}
      data-unit={unit} role="group" aria-label={"Activity by " + unit} onPointerLeave={() => setHover(undefined)}>
      {columns.map((column, i) => {
        const { start, value: n, amounts } = column;
        const detail = [...amounts].map(([lab, value]) => labNames[lab] + " " + count(value)).join(", ");
        const height = n ? Math.max(3, n / max * 100) + "%" : 0;
        return <button key={start} type="button" aria-label={[label(column), valueLabel(n), detail].filter(Boolean).join(", ")}
          className={picked === column ? "is-picked" : ""}
          onPointerEnter={() => setHover(start)} onFocus={() => setHover(start)}
          onBlur={() => setHover(undefined)} onClick={() => setHover(start)}>
          <span className="statistics-stack" style={{ height }}>
            {focus ? <i style={{ background: "var(--accent)", flex: 1 }} /> : data.labs.map(([lab]) =>
              amounts.has(lab) && <i key={lab} style={{ background: labColor(lab), flex: amounts.get(lab) }} />)}
          </span>
          {n > 0 && <b style={{ bottom: height }}>{format(n)}</b>}
          <small>{tick(start, i)}</small>
        </button>;
      })}
      {!max && <span className="statistics-blank">No {name} yet</span>}
    </div>
    <div className="statistics-legend">
      <span>{!picked && { day: "", week: "Weekly · ", month: "Monthly · ", year: "Yearly · " }[unit]}
        {picked ? label(picked) : fmt.formatRange(dateOf(first), dateOf(last))}
        {picked && !focus && <b>{valueLabel(picked.value)}</b>}
      </span>
      <div className="statistics-values">
        {focus && max > 0 && <span><ThreadIcon name="clock" />
          {!picked && "Peak · " + label(peak)}<b>{duration(picked ? picked.value : max)}</b>
        </span>}
        {!focus && data.labs.map(([lab, n]) => <span key={lab} title={labNames[lab]}>
          <LabIcon lab={lab} /><span>{labNames[lab]}</span><b>{count(picked ? picked.amounts.get(lab) ?? 0 : n)}</b>
        </span>)}
      </div>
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

const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

const FocusWeek = memo(function FocusWeek({ week }: { week: Summary["week"] }) {
  const [hover, setHover] = useState<number>();
  const cells = week.flat();
  const max = Math.max(...cells);
  const peak = cells.indexOf(max);
  const picked = hover ?? peak;
  const label = (index: number) => weekdays[Math.floor(index / 24)] + " " + hourLabel(index % 24)
    + " · " + duration(cells[index]);
  return <section className="statistics-card statistics-week">
    <div className="statistics-row">
      <h2 title="Total focus by weekday and local hour, from days with hourly tracking">Weekly focus</h2>
      <span>{max ? label(picked) : "No hourly data yet"}</span>
    </div>
    <div className="statistics-heatmap" onPointerLeave={() => setHover(undefined)}>
      {week.map((hours, d) => <div key={d}>
        <span>{weekdays[d]}</span>
        {hours.map((ms, h) => {
          const index = d * 24 + h;
          return <button key={h} type="button" aria-label={label(index)} tabIndex={index === peak ? 0 : -1}
            className={max && index === picked ? "is-picked" : ""}
            onPointerEnter={() => setHover(index)} onFocus={() => setHover(index)}
            onBlur={() => setHover(undefined)} onClick={() => setHover(index)}
            onKeyDown={event => {
              const offset = { ArrowUp: -24, ArrowDown: 24, ArrowLeft: -1, ArrowRight: 1 }[event.key];
              if (!offset) return;
              event.preventDefault();
              event.currentTarget.closest(".statistics-heatmap")?.querySelectorAll("button")[index + offset]?.focus();
            }}>
            <i className={ms ? "has-focus" : ""} style={ms ? { opacity: .25 + .75 * Math.sqrt(ms / max) } : undefined} />
          </button>;
        })}
        <b>{duration(hours.reduce((sum, ms) => sum + ms, 0))}</b>
      </div>)}
      <div className="statistics-time-axis">
        {[0, 6, 12, 18].map(h => <small key={h} style={{ gridColumn: h + 2 }}>{hourLabel(h)}</small>)}
      </div>
    </div>
  </section>;
});

function DailyRecords({ summary, threads, turns }: { summary: Summary; threads: Breakdown; turns: Breakdown }) {
  const models = new Set([...threads.rows, ...turns.rows].map(row => row.model));
  models.delete(NO_MODEL);
  const average = (n: number) => decimal(summary.active ? n / summary.active : 0);
  return <section className="statistics-card statistics-records">
    <div className="statistics-row"><h2 title="Highest daily totals in this range, showing the latest tie">Daily records</h2></div>
    <div className="statistics-peaks">
      {metrics.map(({ key, name, icon }) => {
        const day = summary.records[key];
        return <div key={key}>
          <ThreadIcon name={icon} /><span>{name}</span>
          <small>{day && fullDate.format(dateOf(day.date))}</small>
          <b>{day ? (key === "focusedMs" ? duration : count)(day[key]) : "-"}</b>
        </div>;
      })}
    </div>
    <dl>
      <div title="Threads per active day"><dt>Avg. threads</dt><dd>{average(summary.threads)}</dd></div>
      <div title="Agent turns per active day"><dt>Avg. turns</dt><dd>{average(summary.turns)}</dd></div>
      <div title="Distinct models reported for threads and turns"><dt>Models used</dt><dd>{count(models.size)}</dd></div>
    </dl>
  </section>;
}

export const StatisticsPanel = memo(function StatisticsPanel({ tabs, active }: { tabs: Tab[]; active: boolean }) {
  const [range, setRange] = useState<StatisticsRange>(7);
  const [metric, setMetric] = useState<Metric>();
  const [mixChoice, setMix] = useState<"threads" | "turns" | "live">();
  const [revision, refresh] = useReducer(n => n + 1, 0);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(refresh, 15_000);
    return () => window.clearInterval(timer);
  }, [active]);
  const snapshot = useMemo(() => {
    if (!active) return null;
    const days = statistics().range(range);
    return {
      days, summary: summarizeActivity(days),
      threads: breakdown(days.map(day => day.models)),
      turns: breakdown(days.map(day => day.turnsByModel)),
    };
  }, [active, range, revision, tabs]);
  if (!snapshot) return null;
  const { days, summary, threads, turns } = snapshot;
  const selected = metric ?? (summary.threads ? "threads" : summary.turns ? "turns" : "focusedMs");
  const mix = mixChoice ?? (selected === "turns" ? "turns" : "threads");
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
        {([7, 14, 30, "all"] as const).map(n => <button key={n} type="button" aria-pressed={range === n}
          onClick={() => setRange(n)}>{n === "all" ? "All time" : n + " days"}</button>)}
      </div>
    </header>
    <section className="statistics-card statistics-activity" aria-label="Activity">
      <div className="statistics-metrics" role="group" aria-label="Activity metric">
        {metrics.map(({ key, name, icon, hint }) => <button type="button" key={key} title={hint}
          aria-pressed={key === selected} onClick={() => {
            setMetric(key);
            if (key !== "focusedMs") setMix(key);
          }}>
          <span><ThreadIcon name={icon} />{name}</span>
          <strong>{key === "focusedMs" ? duration(summary[key]) : count(summary[key])}</strong>
        </button>)}
      </div>
      <ActivityChart key={range} days={days} metric={selected} data={selected === "turns" ? turns : threads} />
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
      <FocusWeek week={summary.week} />
      <DailyRecords summary={summary} threads={threads} turns={turns} />
    </div>
  </div>;
});
