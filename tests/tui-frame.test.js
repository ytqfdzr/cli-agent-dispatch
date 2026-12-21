"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { parseTuiArgs, HELP_TEXT } = require("../tools/tui.js");
const { createFrameRenderer } = require("../tools/lib/frame-diff.js");

test("parseTuiArgs supports --theme/--theme= and --ascii/--unicode without changing default keys", () => {
  const empty = parseTuiArgs([]);
  assert.deepEqual(Object.keys(empty).sort(), ["dir", "error", "help", "local"]);
  assert.equal("theme" in empty, false);
  assert.equal("glyphs" in empty, false);

  const spaced = parseTuiArgs(["--theme", "dark"]);
  assert.equal(spaced.error, null);
  assert.equal(spaced.theme, "dark");

  const equals = parseTuiArgs(["--theme=light"]);
  assert.equal(equals.error, null);
  assert.equal(equals.theme, "light");

  const mono = parseTuiArgs(["--theme", "mono"]);
  assert.equal(mono.error, null);
  assert.equal(mono.theme, "mono");

  const ascii = parseTuiArgs(["--ascii"]);
  assert.equal(ascii.error, null);
  assert.equal(ascii.glyphs, "ascii");

  const unicode = parseTuiArgs(["--unicode"]);
  assert.equal(unicode.error, null);
  assert.equal(unicode.glyphs, "unicode");

  const bad = parseTuiArgs(["--theme", "bad"]);
  assert.equal(bad.error, "未知主题: bad（可选 mono|dark|light）");

  const badEq = parseTuiArgs(["--theme=bad"]);
  assert.equal(badEq.error, "未知主题: bad（可选 mono|dark|light）");
});

test("frame-diff returns full frame first, empty patch when unchanged, line patch otherwise", () => {
  const fr = createFrameRenderer();
  const l1 = ["line1", "line2", "line3", "line4"];
  const first = fr.render(l1, 80, 24);
  assert.equal(first.full, true);
  assert.equal(first.framed, l1.join("\r\n"));

  const same = fr.render(l1.slice(), 80, 24);
  assert.equal(same.full, false);
  assert.equal(same.patch, "");

  const l2 = ["line1", "line2", "line3-changed", "line4"];
  const changed = fr.render(l2, 80, 24);
  assert.equal(changed.full, false);
  assert.ok(changed.patch.includes("\x1b[3;1H"));
  assert.equal(changed.patch.includes("\x1b[1;1H"), false);
  assert.equal(changed.patch.includes("\x1b[2;1H"), false);
  assert.equal(changed.patch.includes("\x1b[4;1H"), false);
  assert.ok(changed.patch.includes("line3-changed"));
  assert.ok(changed.patch.startsWith("\x1b[?2026h"));
  assert.ok(changed.patch.endsWith("\x1b[?2026l"));

  const resized = fr.render(l2, 100, 24);
  assert.equal(resized.full, true);
  assert.equal(resized.framed, l2.join("\r\n"));

  const afterResize = fr.render(l2.slice(), 100, 24);
  assert.equal(afterResize.full, false);
  assert.equal(afterResize.patch, "");

  fr.reset();
  const afterReset = fr.render(l2.slice(), 100, 24);
  assert.equal(afterReset.full, true);
  assert.equal(afterReset.framed, l2.join("\r\n"));
});

test("HELP_TEXT documents theme, glyphs and NO_COLOR", () => {
  assert.ok(HELP_TEXT.includes("--theme"));
  assert.ok(HELP_TEXT.includes("--ascii"));
  assert.ok(HELP_TEXT.includes("NO_COLOR"));
  assert.ok(HELP_TEXT.includes("ROUTER_TUI_THEME"));
  assert.ok(HELP_TEXT.includes("ROUTER_TUI_GLYPHS"));
});
