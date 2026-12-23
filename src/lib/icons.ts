/**
 * The stroke glyphs of the interface.
 *
 * The desktop draws them from here and the phone gets the same outlines as
 * vector drawables. After changing one, run `bun scripts/gen-android-glyphs.mjs`.
 */

/** 24 x 24 outlines used by `ThreadIcon`. */
export const THREAD_ICONS = {
  network: "M15 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0 M8 18a3 3 0 1 1-6 0 3 3 0 1 1 6 0 M22 18a3 3 0 1 1-6 0 3 3 0 1 1 6 0 M10.5 8 6.5 15 M13.5 8 17.5 15 M8 18h8",
  attach: "M21 11 12 20a6 6 0 0 1-8.5-8.5L13 2a4 4 0 0 1 5.7 5.7L9 17.4a2 2 0 0 1-2.8-2.8l9-9",
  threads: "M3 3h18v18H3z M9 3v18 M5.8 7h.4 M5.8 11h.4",
  new: "M13 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-8 M10 14l1-4 9-9 3 3-9 9z",
  plus: "M12 5v14 M5 12h14",
  folder: "M2 7V5a1 1 0 0 1 1-1h6l3 3h9a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z",
  addFolder: "M2 7V5a1 1 0 0 1 1-1h6l3 3h9a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z M12 10v7 M8.5 13.5h7",
  terminal: "M3 4h18v16H3z M7 9l3 3-3 3 M13 15h4",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 7v5l3 2",
  history: "M3 4v6h6 M3.5 10a9 9 0 1 1 1 7 M12 7v5l3 2",
  close: "M6 6l12 12 M18 6 6 18",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0 M15 15l6 6",
  pin: "M8 3h8 M9 3v7l-4 4v1h14v-1l-4-4V3 M12 15v7",
  chevron: "M6 9l6 6 6-6",
  handoff: "M3 7h17l-4-4 M21 17H4l4 4",
  power: "M12 2v10 M6 5a9 9 0 1 0 12 0",
  diff: "M5 3h14v18H5z M12 6v6 M9 9h6 M9 16h6",
  tools: "M3 3h18v18H3z M15 3v18",
  back: "M20 12H4m7-7-7 7 7 7",
  branch: "M7 3v13 M17 8q0 5-5 5t-5 4 M20 5a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M10 19a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  commands: "M4 7l5 5-5 5 M12 17h8",
  send: "M12 20V4 M5 11l7-7 7 7",
  check: "M5 12.5l4.5 4.5L19 7.5",
  pencil: "M4 20h4L19 9l-4-4L4 16z M13 7l4 4",
  unread: "M13 5H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1v-7 M3 7l9 6 4.5-3 M21.5 5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0",
}

/** 16 x 16 outlines of the settings button, the tools panel and message actions. */
export const PANEL_ICONS = {
  settings: "M10 8a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M6.44 3.94 6.61 1.45h2.78l.17 2.49a4.35 4.35 0 0 1 1.18.68l2.24-1.1 1.39 2.41-2.07 1.39a4.35 4.35 0 0 1 0 1.36l2.07 1.39-1.39 2.41-2.24-1.1a4.35 4.35 0 0 1-1.18.68l-.17 2.49H6.61l-.17-2.49a4.35 4.35 0 0 1-1.18-.68l-2.24 1.1-1.39-2.41 2.07-1.39a4.35 4.35 0 0 1 0-1.36L1.63 5.93l1.39-2.41 2.24 1.1a4.35 4.35 0 0 1 1.18-.68z",
  prompts: "M3 2.5h10v8H7l-3.5 3v-3H3z M5.5 5.5h5M5.5 7.8h3.5",
  pulse: "M1.5 8.5h3L6 4l3 8.5 1.5-4h4",
  copy: "M7.5 6h4.5a1.5 1.5 0 0 1 1.5 1.5v4.5a1.5 1.5 0 0 1-1.5 1.5H7.5A1.5 1.5 0 0 1 6 12V7.5A1.5 1.5 0 0 1 7.5 6z M10 6V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v4.5A1.5 1.5 0 0 0 4 10h2",
};
