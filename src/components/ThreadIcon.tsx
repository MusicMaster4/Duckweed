import { THREAD_ICONS } from "../lib/icons";

export function ThreadIcon({ name }: { name: keyof typeof THREAD_ICONS }) {
  return <svg className="thread-icon" viewBox="0 0 24 24" aria-hidden="true"><path d={THREAD_ICONS[name]} /></svg>;
}
