import { flushSync } from "react-dom";

// Settling a thread breaks its title into glyphs from the app's ASCII
// density ramp. Letter by letter they scramble, then fall and thin out until
// they settle as sediment at the bottom of the row. In the Inbox the gap then
// closes, so the rows below drift up instead of jumping.

const ease = "cubic-bezier(.56, 0, .32, 1)";

interface Scene {
  entry: HTMLElement;
  row: HTMLElement;
  box: DOMRect;
  closing: boolean;
}

interface Play {
  animations: Animation[];
  nodes: Element[];
  /** Resolves when the thread may leave the list. */
  done: Promise<unknown>;
  stop: () => void;
}

function layer(className: string, tag = "div") {
  const node = document.createElement(tag);
  node.className = className;
  node.setAttribute("aria-hidden", "true");
  return node;
}

// The block that disappears with the row. A row that is alone in its project
// takes the project heading with it, since the whole group leaves the Inbox.
function leaving(entry: HTMLElement) {
  const group = entry.closest<HTMLElement>("[data-thread-group]");
  return group && group.querySelectorAll(".thread-entry").length === 1 ? group : entry;
}

function collapse(block: HTMLElement, delay: number, duration: number) {
  const style = getComputedStyle(block);
  block.style.overflow = "hidden";
  return block.animate([
    { height: block.offsetHeight + "px", marginTop: style.marginTop, marginBottom: style.marginBottom,
      paddingTop: style.paddingTop, paddingBottom: style.paddingBottom },
    { height: "0px", marginTop: "0px", marginBottom: "0px", paddingTop: "0px", paddingBottom: "0px" },
  ], { delay, duration, easing: ease, fill: "forwards" });
}

function press(button: HTMLElement) {
  return button.animate([
    { transform: "scale(1)" }, { transform: "scale(.8)", offset: .3 },
    { transform: "scale(1.12)", offset: .65 }, { transform: "scale(1)" },
  ], { duration: 280, easing: "ease-out" });
}

function inboxCount() {
  return document.querySelector<HTMLElement>('[data-thread-filter="Inbox"] i');
}

// The app's ASCII density ramp, densest first.
const DENSE = "▓@%#▒@";
const FALLING = "#*+=-:.";
const GLYPH_RATE = 26;

function glyphHash(seed: number) {
  const value = Math.sin(seed * 127.1 + 311.7) * 43758.5453;
  return value - Math.floor(value);
}

interface Grain {
  node: HTMLElement;
  char: string;
  delay: number;
  drop: number;
  drift: number;
  seed: number;
  last: string;
}

// Visible characters of the title, positioned over the row. CSS draws the
// ellipsis of a clipped title without a character, so the letters under it
// are dropped and an ellipsis grain takes their place.
function grains(entry: HTMLElement, box: DOMRect) {
  const text = entry.querySelector<HTMLElement>(".thread-title-text");
  const node = text?.firstChild;
  const out: { char: string; rect: DOMRect }[] = [];
  if (!text || !node || node.nodeType !== Node.TEXT_NODE) return { out, font: "", color: "" };
  const style = getComputedStyle(text);
  const font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const clip = text.getBoundingClientRect();
  const clipped = text.scrollWidth > text.clientWidth + 1;
  const range = document.createRange();
  const value = node.textContent ?? "";
  let limit = Math.min(clip.right, box.right);
  if (clipped) {
    const ellipsis = document.createElement("canvas").getContext("2d");
    if (ellipsis) ellipsis.font = font;
    limit -= ellipsis?.measureText("…").width ?? 10;
  }
  for (let index = 0; index < value.length && out.length < 64; index++) {
    range.setStart(node, index);
    range.setEnd(node, index + 1);
    const rect = range.getBoundingClientRect();
    if (rect.right > limit + .5) break;
    if (rect.width) out.push({ char: value[index], rect });
  }
  const last = out.at(-1)?.rect;
  if (clipped && last) out.push({ char: "…", rect: new DOMRect(last.right, last.top, 10, last.height) });
  return { out, font, color: style.color };
}

function playAscii({ entry, row, box, closing }: Scene): Play {
  const field = layer("thread-settle-ascii");
  entry.append(field);
  const { out, font, color } = grains(entry, box);
  const icon = row.querySelector(".agent-provider-icon, .thread-icon")?.getBoundingClientRect();
  const floor = box.height - 9;
  const all: Grain[] = [];
  const spread = 240;

  const add = (char: string, x: number, y: number, height: number, order: number, original: boolean) => {
    const node = layer("thread-settle-grain", "span");
    node.textContent = char;
    Object.assign(node.style, { left: x + "px", top: y + "px", lineHeight: height + "px" });
    if (original) Object.assign(node.style, { font, color });
    field.append(node);
    const seed = all.length + 1;
    all.push({
      node, char, seed, last: char,
      delay: order * spread + glyphHash(seed * 3.1) * 40,
      drop: Math.max(2, floor - y) + glyphHash(seed * 7.7) * 2,
      drift: (glyphHash(seed * 5.3) - .5) * 5,
    });
  };

  const span = Math.max(1, out.length);
  if (icon) add("@", icon.left - box.left + icon.width / 2 - 4, icon.top - box.top, icon.height, 0, false);
  out.forEach(({ char, rect }, index) => {
    if (char.trim()) add(char, rect.left - box.left, rect.top - box.top, rect.height, (index + 1) / (span + 1), true);
  });

  const animations: Animation[] = [];
  const hide = { duration: 1, fill: "forwards" as const };
  const titleRow = entry.querySelector(".thread-row-title");
  const rowIcon = row.querySelector(".agent-provider-icon, .thread-icon");
  if (titleRow) animations.push(titleRow.animate([{ opacity: 0 }, { opacity: 0 }], hide));
  if (rowIcon) animations.push(rowIcon.animate([{ opacity: 0 }, { opacity: 0 }], hide));

  // Each grain holds its letter for a beat, scrambles through the dense end of
  // the ramp, then falls and thins out until it lands as a dot.
  const hold = 70;
  const scramble = 130;
  const fall = 300;
  const rest = 160;
  const life = hold + scramble + fall;
  const end = spread + 40 + life + rest;
  let frame = 0;
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const start = performance.now();

  const tick = (now: number) => {
    const elapsed = now - start;
    const step = Math.floor(elapsed / (1000 / GLYPH_RATE));
    for (const grain of all) {
      const age = elapsed - grain.delay;
      let glyph = grain.char;
      let y = 0;
      let x = 0;
      let opacity = 1;
      let ascii = false;
      if (age > hold && age <= hold + scramble) {
        ascii = true;
        glyph = DENSE[Math.floor(glyphHash(grain.seed * 13 + step) * DENSE.length)];
        y = -1.5 * Math.sin(((age - hold) / scramble) * Math.PI);
      } else if (age > hold + scramble) {
        ascii = true;
        const t = Math.min(1, (age - hold - scramble) / fall);
        y = grain.drop * t * t;
        x = grain.drift * t;
        const level = Math.min(FALLING.length - 1, Math.floor(t * FALLING.length));
        glyph = t >= 1 ? "." : FALLING[level];
        const settled = age - life;
        if (settled > 0) opacity = Math.max(0, 1 - settled / rest);
      }
      if (glyph !== grain.last) {
        grain.node.textContent = glyph;
        grain.last = glyph;
      }
      if (ascii !== ("ascii" in grain.node.dataset)) {
        if (ascii) grain.node.dataset.ascii = "";
        else delete grain.node.dataset.ascii;
      }
      grain.node.style.transform = `translate(${x}px, ${y}px)`;
      grain.node.style.opacity = String(opacity);
    }
    if (elapsed < end) frame = requestAnimationFrame(tick);
    else finish();
  };
  frame = requestAnimationFrame(tick);
  // Frames stop while the window is hidden. The settle must still land.
  const fallback = window.setTimeout(finish, end + 400);

  let closed: Promise<unknown> = done;
  if (closing) {
    const shut = collapse(leaving(entry), end - 300, 260);
    animations.push(shut);
    closed = Promise.all([done, shut.finished]);
  }
  return { animations, nodes: [field], done: closed, stop: () => {
    cancelAnimationFrame(frame);
    window.clearTimeout(fallback);
  } };
}

/**
 * Plays the settle animation from a row's settle button, then runs `commit`.
 * `closing` means the row leaves the visible list, so the gap closes.
 */
export function settleThread(button: HTMLElement, closing: boolean, commit: () => void) {
  const entry = button.closest<HTMLElement>(".thread-entry");
  const row = entry?.querySelector<HTMLElement>(".thread-row");
  if (!entry || !row || !entry.animate || document.hidden ||
      matchMedia("(prefers-reduced-motion: reduce)").matches || entry.hasAttribute("data-settling")) {
    commit();
    return;
  }

  const block = leaving(entry);
  const scene = { entry, row, box: entry.getBoundingClientRect(), closing };
  entry.dataset.settling = "";
  button.dataset.settled = "";
  const pop = press(button);
  const play = playAscii(scene);

  void play.done.catch(() => undefined).then(() => {
    try {
      flushSync(commit);
    } finally {
      // Whatever survives the commit (the row in a filter that keeps it, or
      // a group that still holds other threads) returns to its normal state.
      play.stop();
      pop.cancel();
      play.animations.forEach(animation => animation.cancel());
      play.nodes.forEach(node => node.remove());
      block.style.removeProperty("overflow");
      delete entry.dataset.settling;
      delete button.dataset.settled;
      bumpInbox();
    }
  });
}

function bumpInbox() {
  inboxCount()?.animate([
    { transform: "scale(1)" }, { transform: "scale(1.35)", offset: .35 }, { transform: "scale(1)" },
  ], { duration: 280, easing: "ease-out" });
}
