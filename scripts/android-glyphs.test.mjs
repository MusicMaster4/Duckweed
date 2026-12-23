import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { DRAWABLES, androidGlyphs, staleGlyphs } from "./gen-android-glyphs.mjs";

const read = (file) => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
const files = androidGlyphs();

describe("phone icons", () => {
  test("match the outlines the desktop draws", () => {
    const outdated = Object.entries(files)
      .filter(([name, xml]) => {
        const file = path.join(DRAWABLES, name);
        return !existsSync(file) || read(file) !== xml;
      })
      .map(([name]) => name);
    // Run `bun scripts/gen-android-glyphs.mjs` when this fails.
    expect(outdated).toEqual([]);
    expect(staleGlyphs(files, read)).toEqual([]);
  });

  test("use path data the Android parser accepts", () => {
    for (const [name, xml] of Object.entries(files)) {
      const paths = [...xml.matchAll(/android:pathData="([^"]*)"/g)].map(([, data]) => data);
      expect(paths.length, name).toBeGreaterThan(0);
      for (const data of paths) expect(data, name).toMatch(/^[mM][\sMmLlHhVvCcSsQqTtAaZz0-9.,-]*$/);
    }
  });
});

describe("phone palette", () => {
  test("keeps the desktop's theme colors", () => {
    const css = read("src/styles.css");
    const colors = read("android/app/src/main/res/values/colors.xml");
    const token = (name) => new RegExp(`--${name}: (#[0-9a-f]{6});`).exec(css)[1].toUpperCase();
    const color = (name) => new RegExp(`name="duckweed_${name}">(#[0-9A-F]{6,8})<`).exec(colors)[1];
    for (const [phone, desktop] of Object.entries({
      background: "bg", pane: "bg-pane", surface: "bg-raised", surface_high: "bg-elevated",
      text: "text", text_dim: "text-dim", text_faint: "text-faint",
      accent: "accent", accent_strong: "accent-strong", attention: "amber", error: "rose",
    })) expect(color(phone), phone).toBe(token(desktop));
  });
});
