import { REPEAT_MINUTES, type RepeatCount, type TimedSend } from "../lib/scheduledSend";

export function repeatSettings(repeat?: TimedSend["repeat"]) {
  return {
    minutes: repeat?.minutes ?? 0,
    count: typeof repeat?.remaining === "number" ? repeat.remaining : 3,
    unlimited: repeat?.remaining === "unlimited",
  };
}

type Settings = ReturnType<typeof repeatSettings>;

export function repeatCount({ minutes, count, unlimited }: Settings): RepeatCount {
  if (!minutes) return 1;
  return unlimited ? "unlimited" : count;
}

interface Props {
  label: string;
  value: Settings;
  onChange: (value: Settings) => void;
}

export function RepeatFields({ label, value, onChange }: Props) {
  const { minutes, count, unlimited } = value;
  return (
    <>
      <label>Repeat
        <select value={minutes} onChange={e => onChange({ ...value, minutes: Number(e.target.value) })}>
          <option value={0}>Once</option>
          {REPEAT_MINUTES.map(n => <option value={n} key={n}>Every {n < 60 ? n + " min" : n / 60 + " h"}</option>)}
        </select>
      </label>
      {minutes > 0 && <>
        <label>{label}
          <input type="number" min={1} max={Number.MAX_SAFE_INTEGER} value={unlimited ? "" : count || ""}
            disabled={unlimited} placeholder={unlimited ? "Unlimited" : undefined}
            onChange={e => onChange({ ...value, count: Number(e.target.value) })} />
        </label>
        <label className="repeat-unlimited">
          <input type="checkbox" checked={unlimited}
            onChange={e => onChange({ ...value, unlimited: e.target.checked })} />
          Repeat until canceled
        </label>
      </>}
    </>
  );
}
