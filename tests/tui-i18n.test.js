"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tui = require("../tools/tui.js");

const {
  SUPPORTED_LANGS,
  LANG_OPTIONS,
  MESSAGES,
  normalizeLang,
  resolveLang,
  createTranslator,
} = require("../tools/lib/i18n.js");

const {
  stripAnsi,
  displayWidth,
  renderScreen,
} = require("../tools/lib/screen.js");

const CJK_RE = /[\u4e00-\u9fff]/;

function makeCfg() {
  return {
    defaultProfile: "quality",
    defaultCliPriority: ["codebuddy", "qoder"],
    adapters: {
      codebuddy: {
        bin: "codebuddy",
        attachFlag: "--attach",
        models: { "deepseek-flash": "deepseek-real" },
      },
      qoder: { bin: "qoder", models: { "minimax-m4": "MiniMax-M4" } },
    },
    models: {
      "deepseek-flash": {
        description: "fast model",
        tier: "low",
        reasoningEffort: "high",
        contextWindow: "200k",
      },
      "minimax-m4": {
        description: "balanced model",
        tier: "mid",
        reasoningEffort: "medium",
        contextWindow: "400k",
      },
    },
    lanes: {
      main: { description: "main lane", candidates: ["deepseek-flash", "minimax-m4"] },
    },
    profiles: {
      quality: {
        description: "quality profile",
        poolPriority: ["codebuddy"],
        allowedTiers: ["low", "mid"],
        downgradeEffort: false,
        capContext: "400k",
      },
    },
    meta: { name: "default-en-multi-cli" },
  };
}

function makeState(extra = {}) {
  return {
    activeTab: "platforms",
    local: false,
    targetPath: "/tmp/router.config.json",
    activePresets: ["/tmp/default.preset.json"],
    presetCfg: { meta: { name: "default-en-multi-cli" } },
    mergedCfg: makeCfg(),
    cooldowns: {
      "codebuddy:*": Date.now() + 120000,
      "qoder:MiniMax-M4": Date.now() + 45000,
    },
    probeCache: { codebuddy: { resolvedPath: "/usr/local/bin/codebuddy" } },
    trustTargetDir: "/tmp/does-not-exist-t8a",
    trustSelected: { codebuddy: true },
    trustEntries: [
      {
        id: "codebuddy",
        supported: true,
        exactTrusted: true,
        trusted: true,
        exists: true,
        displayConfigPath: "/home/u/.codebuddy/settings.json",
      },
      {
        id: "qoder",
        supported: true,
        exactTrusted: false,
        trusted: true,
        exists: false,
        inheritedFrom: "/parent",
        displayConfigPath: "/home/u/.qoder/settings.json",
      },
      {
        id: "codearts",
        supported: true,
        exactTrusted: false,
        trusted: false,
        exists: false,
        displayConfigPath: "/home/u/.codearts/settings.json",
      },
      {
        id: "broken",
        supported: true,
        error: "parse failed",
        exists: true,
        displayConfigPath: "/home/u/.broken/settings.json",
      },
      {
        id: "unsupported-cli",
        supported: false,
        unsupportedReason: "未配置目录信任驱动",
      },
    ],
    trustLastResults: [
      { id: "codebuddy", status: "OK" },
      { id: "qoder", status: "SKIP" },
      { id: "codearts", status: "FAIL", message: "write failed" },
    ],
    modal: null,
    ...extra,
  };
}

function makeViews() {
  const base = makeState();
  const views = [];
  const push = (name, extra) => {
    views.push({ name, state: makeState(extra) });
  };

  push("tab1-platforms", { activeTab: "platforms", subView: null });
  push("tab1-mapping", {
    activeTab: "platforms",
    subView: "mapping",
    selAdapter: 0,
    selMapping: 1,
  });
  push("tab2-lanes-wide", {
    activeTab: "models",
    laneMode: "lanes",
    selLane: 0,
    selCandidate: 0,
    laneFocus: "right",
  });
  push("tab2-lanes-narrow", {
    activeTab: "models",
    laneMode: "lanes",
    selLane: 0,
    selCandidate: 1,
    laneFocus: "left",
  });
  push("tab2-catalog", {
    activeTab: "models",
    laneMode: "catalog",
    selCatalog: 0,
  });
  push("tab3-profiles", { activeTab: "profiles", profileFocus: "profiles" });
  push("tab3-cooldowns", { activeTab: "profiles", profileFocus: "cooldowns" });
  push("tab4-trust", { activeTab: "trust", selTrust: 1 });

  push("modal-form", {
    activeTab: "platforms",
    modal: {
      type: "form",
      title: "Edit Platform: codebuddy",
      fields: [
        { key: "name", label: "Name", value: "codebuddy", type: "text" },
        { key: "bin", label: "Command", value: "codebuddy", type: "text" },
        {
          key: "positionalPrompt",
          label: "positionalPrompt",
          value: true,
          type: "enum",
          options: [true, false],
        },
      ],
      focusIndex: 2,
      editing: true,
    },
  });

  push("modal-probe-running", {
    activeTab: "platforms",
    modal: {
      type: "probe",
      phase: "running",
      adapterName: "mock-cli",
      probeModel: "mock-model",
      elapsedMs: 1234,
      result: null,
    },
  });

  for (const status of ["PASS", "WARN", "FAIL"]) {
    push(`modal-probe-${status}`, {
      activeTab: "platforms",
      modal: {
        type: "probe",
        phase: "result",
        adapterName: "mock-cli",
        probeModel: "mock-model",
        result: {
          status,
          stage: "probe",
          reason: `probe result ${status}: english only`,
          durationMs: 1234,
          resolvedModel: "mapped-real-model",
          commandPreview: 'node mock.js --model mapped-real-model "Reply with OK only"',
          stdoutSnippet: status === "PASS" ? "OK mapped-real-model" : "",
          stderrSnippet: status === "PASS" ? "" : "429 rate limit exceeded",
        },
      },
    });
  }

  push("modal-confirm", {
    activeTab: "trust",
    modal: {
      type: "confirm",
      title: "Confirm batch folder trust",
      lines: ["Trust the following folders:", "  codebuddy -> /tmp/x"],
    },
  });

  push("modal-select", {
    activeTab: "platforms",
    modal: {
      type: "select",
      purpose: "adapter-preset",
      title: "Add CLI Platform: Choose Preset",
      items: [
        { key: "opencode", label: "OpenCode", bin: "opencode" },
        { key: "codebuddy", label: "CodeBuddy", bin: "codebuddy" },
        { key: "qoder", label: "Qoder", bin: "qoder" },
        { key: "codearts", label: "Huawei CodeArts", bin: "codearts" },
        { key: "claude", label: "Claude Code", bin: "claude" },
        { key: "codex", label: "Codex CLI", bin: "codex" },
        { key: "custom", label: "自定义 CLI", labelKey: "preset.custom.label", bin: "custom-cli" },
      ],
      focusIndex: 1,
      defaultRows: 7,
    },
  });

  push("modal-help", {
    activeTab: "platforms",
    modal: { type: "help", title: "Keyboard Help" },
  });

  push("modal-language", {
    activeTab: "platforms",
    modal: { type: "language", focusIndex: 0, currentLang: "zh" },
  });

  // silence unused warning
  void base;
  return views;
}

function assertGeometry(label, output, cols, rows) {
  const lines = output.split("\n");
  assert.equal(lines.length, rows, `${label}: lines ${lines.length} != rows ${rows}`);
  for (let i = 0; i < lines.length; i++) {
    const w = displayWidth(stripAnsi(lines[i]));
    assert.equal(w, cols, `${label}: line ${i} width ${w} != cols ${cols}`);
  }
}

test("normalizeLang handles valid and invalid values", () => {
  assert.deepEqual(SUPPORTED_LANGS, ["zh", "en"]);
  assert.equal(normalizeLang("zh"), "zh");
  assert.equal(normalizeLang("zh-CN"), "zh");
  assert.equal(normalizeLang("  ZH-HANS "), "zh");
  assert.equal(normalizeLang("cn"), "zh");
  assert.equal(normalizeLang("en"), "en");
  assert.equal(normalizeLang("en-US"), "en");
  assert.equal(normalizeLang("EN-gb"), "en");
  assert.equal(normalizeLang("fr"), null);
  assert.equal(normalizeLang(""), null);
  assert.equal(normalizeLang(null), null);
  assert.equal(normalizeLang(undefined), null);
});

test("resolveLang honours priority and falls back to zh", () => {
  assert.equal(resolveLang({ lang: "en", configLang: "zh" }, { env: { ROUTER_TUI_LANG: "zh" } }), "en");
  assert.equal(resolveLang({ configLang: "zh" }, { env: { ROUTER_TUI_LANG: "en-US" } }), "en");
  assert.equal(resolveLang({ configLang: "en" }, { env: {} }), "en");
  assert.equal(resolveLang({ lang: "bad", configLang: "en" }, { env: { ROUTER_TUI_LANG: "nope" } }), "en");
  assert.equal(resolveLang({ lang: "bad", configLang: "bad" }, { env: { ROUTER_TUI_LANG: "bad" } }), "zh");
  assert.equal(resolveLang({}, {}), "zh");
  assert.equal(resolveLang(), "zh");
});

test("MESSAGES zh/en key sets match and translator interpolates", () => {
  const zhKeys = Object.keys(MESSAGES.zh).sort();
  const enKeys = Object.keys(MESSAGES.en).sort();
  assert.deepEqual(zhKeys, enKeys);
  assert.ok(zhKeys.length > 100);

  const zh = createTranslator("zh-CN");
  assert.equal(zh.lang, "zh");
  assert.equal(zh.isZh, true);
  assert.equal(zh.isEn, false);
  assert.equal(
    zh.t("trust.selected", { count: 2, total: 5 }),
    "已选 2/5"
  );
  assert.equal(zh.t("trust.selected", { count: undefined, total: 4 }), "已选 /4");
  assert.equal(zh.t("trust.selected", { count: null, total: 4 }), "已选 /4");

  const en = createTranslator("en-US");
  assert.equal(en.lang, "en");
  assert.equal(en.isEn, true);
  assert.equal(en.t("trust.selected", { count: 1, total: 3 }), "Selected 1/3");
  assert.equal(en.t("no.such.key"), "no.such.key");

  const fallback = createTranslator("unknown");
  assert.equal(fallback.lang, "zh");
  assert.equal(fallback.t("langModal.title"), "语言切换 / Language");
});

test("LANG_OPTIONS exposes both languages", () => {
  assert.equal(LANG_OPTIONS.length, 2);
  assert.equal(LANG_OPTIONS[0].id, "zh");
  assert.equal(LANG_OPTIONS[0].label, "中文 (简体)");
  assert.equal(LANG_OPTIONS[1].id, "en");
  assert.equal(LANG_OPTIONS[1].label, "English");
});

test("renderScreen geometry is exact for zh/en across sizes and views", () => {
  const views = makeViews();
  const sizes = [
    [76, 16],
    [80, 24],
    [120, 30],
  ];
  for (const lang of ["zh", "en"]) {
    for (const [cols, rows] of sizes) {
      for (const view of views) {
        const out = renderScreen(view.state, cols, rows, {
          theme: "mono",
          glyphs: "ascii",
          lang,
          tick: 3,
        });
        assertGeometry(`${lang}/${view.name} @${cols}x${rows}`, out, cols, rows);
      }
    }
  }
});

test("renderScreen never throws on tiny sizes in both languages", () => {
  const views = makeViews();
  for (const lang of ["zh", "en"]) {
    for (const [cols, rows] of [
      [20, 6],
      [1, 1],
      [20, 1],
    ]) {
      for (const view of views) {
        const out = renderScreen(view.state, cols, rows, { lang });
        const lines = out.split("\n");
        assert.ok(lines.length <= rows);
        for (const line of lines) {
          assert.ok(displayWidth(stripAnsi(line)) <= cols);
        }
      }
    }
  }
});

test("en mode renders pure English UI for tabs, form, probe, confirm and help", () => {
  const views = makeViews().filter((v) => v.name !== "modal-language");
  for (const view of views) {
    for (const [cols, rows] of [
      [76, 16],
      [80, 24],
      [120, 30],
    ]) {
      const out = renderScreen(view.state, cols, rows, {
        theme: "mono",
        glyphs: "ascii",
        lang: "en",
        tick: 3,
      });
      const plain = stripAnsi(out);
      const hit = plain.match(CJK_RE);
      assert.equal(
        hit,
        null,
        `${view.name} @${cols}x${rows} leaked CJK: ${hit && hit[0]}`
      );
    }
  }

  const trustOut = stripAnsi(
    renderScreen(makeState({ activeTab: "trust" }), 120, 30, { lang: "en" })
  );
  assert.ok(trustOut.includes("Folder Trust · Target Dir:"));
  assert.ok(trustOut.includes("[Trusted]"));
  assert.ok(trustOut.includes("[Inherited]"));
  assert.ok(trustOut.includes("[Untrusted]"));
  assert.ok(trustOut.includes("[Corrupt JSON]"));
  assert.ok(trustOut.includes("[Unsupported]"));
  assert.ok(trustOut.includes("No folder trust driver configured"));
  assert.ok(trustOut.includes("Recent:"));
  assert.ok(trustOut.includes("Stats:"));
  assert.ok(trustOut.includes("(new)"));
  assert.ok(trustOut.includes("(inherited from /parent)"));
  assert.ok(trustOut.includes("Lang"));

  const platformsOut = stripAnsi(
    renderScreen(makeState({ activeTab: "platforms" }), 120, 30, { lang: "en" })
  );
  assert.ok(platformsOut.includes("EN"));
  assert.ok(platformsOut.includes("1 Platforms & Maps"));

  const zhOut = stripAnsi(
    renderScreen(makeState({ activeTab: "platforms" }), 120, 30, { lang: "zh" })
  );
  assert.ok(zhOut.includes("中文"));
  assert.ok(zhOut.includes("1 平台与映射"));
  assert.ok(zhOut.includes("语言"));
});

test("zh default keeps required compatibility substrings", () => {
  const platforms = stripAnsi(
    renderScreen(makeState({ activeTab: "platforms" }), 120, 30)
  );
  assert.ok(platforms.includes("CLI Adapters"));

  const profiles = stripAnsi(
    renderScreen(makeState({ activeTab: "profiles" }), 120, 30)
  );
  assert.ok(profiles.includes("Active Preset:"));

  const noPreset = stripAnsi(
    renderScreen(
      makeState({ activeTab: "profiles", activePresets: [], presetCfg: null }),
      120,
      30
    )
  );
  assert.ok(noPreset.includes("No Preset (press 3 -> i to import)"));

  const withPreset = stripAnsi(
    renderScreen(makeState({ activeTab: "profiles" }), 120, 30)
  );
  assert.ok(withPreset.includes("Active Preset: default-en-multi-cli (1)"));

  const errOut = stripAnsi(
    renderScreen(
      makeState({ activeTab: "profiles", presetError: "missing preset" }),
      120,
      30
    )
  );
  assert.ok(errOut.includes("Preset Error:"));

  const trust = stripAnsi(
    renderScreen(makeState({ activeTab: "trust" }), 120, 30)
  );
  assert.ok(trust.includes("[4] Folder Trust"));
  assert.ok(trust.includes("目标目录:"));
  assert.ok(trust.includes("[已信任]"));
  assert.ok(trust.includes("[继承信任]"));
  assert.ok(trust.includes("[未信任]"));
  assert.ok(trust.includes("[不支持]"));
  assert.ok(trust.includes("[JSON损坏]"));
  assert.ok(trust.includes("最近执行:"));
  assert.ok(trust.includes("统计:"));

  const alerts = stripAnsi(
    renderScreen(
      makeState({
        rawError: "Unexpected token",
        shadowWarning: "shadow",
        presetError: "missing",
      }),
      120,
      30
    )
  );
  assert.ok(alerts.includes("!RAW-JSON"));
  assert.ok(alerts.includes("!SHADOW"));
  assert.ok(alerts.includes("!PRESET"));
  assert.ok(alerts.includes("RAW JSON ERROR:"));
});

test("language modal overlays centered and shows bilingual title, options and markers", () => {
  for (const lang of ["zh", "en"]) {
    const state = makeState({
      activeTab: "platforms",
      modal: { type: "language", focusIndex: 1, currentLang: "zh" },
    });
    const out = renderScreen(state, 100, 26, {
      theme: "mono",
      glyphs: "ascii",
      lang,
    });
    const plain = stripAnsi(out);
    assert.ok(plain.includes("语言切换 / Language"));
    assert.ok(plain.includes("中文 (简体)"));
    assert.ok(plain.includes("English"));
    assert.ok(plain.includes("[当前]") || plain.includes("[Active]"));
    assert.ok(plain.includes("CLI Adapters"));
    // Verify modal box is centered horizontally: title box starts after left margin.
    const lines = out.split("\n");
    const titleLineIdx = lines.findIndex((l) => stripAnsi(l).includes("语言切换 / Language"));
    assert.ok(titleLineIdx > 0);
    const titleLine = stripAnsi(lines[titleLineIdx]);
    const leading = titleLine.search(/\+/);
    assert.ok(leading > 0, "expected centered box with left margin");
    assert.ok(leading < 20, `expected centered box, got margin ${leading}`);
  }
});

test("language modal shows zh active marker and current language radio", () => {
  const out = stripAnsi(
    renderScreen(
      makeState({
        activeTab: "platforms",
        modal: { type: "language", focusIndex: 0, currentLang: "zh" },
      }),
      100,
      26,
      { theme: "mono", glyphs: "ascii", lang: "zh" }
    )
  );
  assert.ok(out.includes("1. * 中文 (简体)"));
  assert.ok(out.includes("[当前]"));
  assert.ok(out.includes("按 Enter 立即生效并保存至配置，Esc 取消"));
});

// ---------------------------------------------------------------------------
// T8b end-to-end: language switching, persistence, bilingual UI and CLI flags
// ---------------------------------------------------------------------------

function makeTempDirs(prefix) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-work-`));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-home-`));
  const cooldownFile = path.join(workDir, "cooldown.json");
  return { workDir, homeDir, cooldownFile };
}

function cleanupDirs({ workDir, homeDir }) {
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.rmSync(homeDir, { recursive: true, force: true });
}

test("T8b: L opens language modal, down+enter switches to en, persists tui.lang and restores on new state", () => {
  const dirs = makeTempDirs("tui-i18n-switch");
  const { workDir, homeDir, cooldownFile } = dirs;
  try {
    const state = tui.createInitialState({ workDir, homeDir, cooldownFile, env: {} });
    assert.equal(state.ui.lang, "zh");
    assert.deepEqual(Object.keys(state.ui).sort(), ["glyphs", "lang", "theme"]);

    tui.handleKeypress(state, "L", { name: "l", shift: true });
    assert.ok(state.modal);
    assert.equal(state.modal.type, "language");
    assert.equal(state.modal.title, "语言切换 / Language");
    assert.equal(state.modal.focusIndex, 0);
    assert.equal(state.modal.currentLang, "zh");
    assert.deepEqual(state.modal.options, LANG_OPTIONS);

    tui.handleKeypress(state, "", { name: "down" });
    assert.equal(state.modal.focusIndex, 1);

    tui.handleKeypress(state, "\r", { name: "return" });
    assert.equal(state.modal, null);
    assert.equal(state.ui.lang, "en");
    assert.equal(state.statusMessage, "Language switched to English");

    const rawPath = path.join(homeDir, ".agent-router.json");
    const raw = JSON.parse(fs.readFileSync(rawPath, "utf8"));
    assert.equal(raw.tui.lang, "en");

    const rendered = stripAnsi(
      renderScreen(state, 100, 26, {
        ...state.ui,
        tick: state.uiTick || 0,
      })
    );
    assert.ok(rendered.includes("1 Platforms & Maps"));
    assert.ok(rendered.includes("Lang"));
    assert.equal(rendered.match(CJK_RE), null);

    const restored = tui.createInitialState({ workDir, homeDir, cooldownFile, env: {} });
    assert.equal(restored.ui.lang, "en");
  } finally {
    cleanupDirs(dirs);
  }
});

test("T8b: L then 1 switches back to zh; L then down then Esc cancels without change", () => {
  const dirs = makeTempDirs("tui-i18n-cancel");
  const { workDir, homeDir, cooldownFile } = dirs;
  try {
    const state = tui.createInitialState({
      workDir,
      homeDir,
      cooldownFile,
      lang: "en",
      env: {},
    });
    assert.equal(state.ui.lang, "en");

    tui.handleKeypress(state, "l", { name: "l" });
    assert.equal(state.modal.type, "language");
    assert.equal(state.modal.focusIndex, 1);
    tui.handleKeypress(state, "1", { name: "1" });
    assert.equal(state.modal, null);
    assert.equal(state.ui.lang, "zh");
    assert.equal(state.statusMessage, "界面语言已切换为 中文 (简体)");
    const rawPath = path.join(homeDir, ".agent-router.json");
    assert.equal(JSON.parse(fs.readFileSync(rawPath, "utf8")).tui.lang, "zh");

    tui.handleKeypress(state, "L", { name: "l", shift: true });
    assert.equal(state.modal.type, "language");
    assert.equal(state.modal.focusIndex, 0);
    tui.handleKeypress(state, "", { name: "down" });
    assert.equal(state.modal.focusIndex, 1);
    tui.handleKeypress(state, "", { name: "escape" });
    assert.equal(state.modal, null);
    assert.equal(state.ui.lang, "zh");
    assert.equal(JSON.parse(fs.readFileSync(rawPath, "utf8")).tui.lang, "zh");
  } finally {
    cleanupDirs(dirs);
  }
});

test("T8b: typing l/L while editing a form does not open the language modal", () => {
  const dirs = makeTempDirs("tui-i18n-form-edit");
  const { workDir, homeDir, cooldownFile } = dirs;
  try {
    const state = tui.createInitialState({ workDir, homeDir, cooldownFile, env: {} });
    tui.handleKeypress(state, "4", { name: "4" });
    tui.handleKeypress(state, "e", { name: "e" });
    assert.ok(state.modal);
    assert.equal(state.modal.type, "form");
    assert.equal(state.modal.purpose, "trust-dir");

    tui.handleKeypress(state, "\r", { name: "return" });
    assert.equal(state.modal.editing, true);
    const before = state.modal.fields[0].value;
    tui.handleKeypress(state, "l", { name: "l" });
    tui.handleKeypress(state, "L", { name: "l", shift: true });
    assert.equal(state.modal.type, "form");
    assert.equal(state.modal.fields[0].value, `${before}lL`);
    assert.equal(state.ui.lang, "zh");
  } finally {
    cleanupDirs(dirs);
  }
});

test("T8b: en mode has no Chinese leaks in forms, help, trust confirm and toggle status", () => {
  const dirs = makeTempDirs("tui-i18n-en-flows");
  const { workDir, homeDir, cooldownFile } = dirs;
  try {
    fs.writeFileSync(
      path.join(homeDir, ".agent-router.json"),
      JSON.stringify({
        extends: path.resolve(__dirname, "../presets/default.preset.json"),
        tui: { lang: "en" },
      }),
      "utf8"
    );
    const state = tui.createInitialState({ workDir, homeDir, cooldownFile, env: {} });
    assert.equal(state.ui.lang, "en");
    assert.ok(Object.keys(state.mergedCfg.adapters || {}).length > 0);

    // Platform edit form
    tui.handleKeypress(state, "1", { name: "1" });
    state.selAdapter = 0;
    tui.handleKeypress(state, "e", { name: "e" });
    assert.ok(state.modal);
    assert.equal(state.modal.type, "form");
    assert.match(state.modal.title, /^Edit Platform: /);
    assert.equal(CJK_RE.test(state.modal.title), false);
    for (const field of state.modal.fields) {
      assert.equal(CJK_RE.test(field.label), false, `label leaked CJK: ${field.label}`);
    }
    const formOut = stripAnsi(renderScreen(state, 120, 30, { ...state.ui }));
    assert.equal(formOut.match(CJK_RE), null);
    tui.handleKeypress(state, "", { name: "escape" });
    assert.equal(state.modal, null);

    // Help modal
    tui.handleKeypress(state, "?", { name: "?", shift: true });
    assert.ok(state.modal);
    assert.equal(state.modal.type, "help");
    assert.equal(state.modal.title, "Keyboard Help");
    assert.equal(CJK_RE.test(state.modal.title), false);
    const helpOut = stripAnsi(renderScreen(state, 120, 30, { ...state.ui }));
    assert.equal(helpOut.match(CJK_RE), null);
    tui.handleKeypress(state, "", { name: "escape" });
    assert.equal(state.modal, null);

    // Tab 4 confirm modal
    tui.handleKeypress(state, "4", { name: "4" });
    tui.handleKeypress(state, "a", { name: "a" });
    tui.handleKeypress(state, "\r", { name: "return" });
    assert.ok(state.modal);
    assert.equal(state.modal.type, "confirm");
    assert.equal(CJK_RE.test(state.modal.title), false, state.modal.title);
    for (const line of state.modal.lines) {
      assert.equal(CJK_RE.test(line), false, `confirm line leaked CJK: ${line}`);
    }
    const confirmOut = stripAnsi(renderScreen(state, 120, 30, { ...state.ui }));
    assert.equal(confirmOut.match(CJK_RE), null);
    tui.handleKeypress(state, "", { name: "escape" });
    assert.equal(state.modal, null);

    // Toggle platform status message
    tui.handleKeypress(state, "1", { name: "1" });
    state.selAdapter = 0;
    state.statusMessage = "";
    tui.handleKeypress(state, " ", { name: "space" });
    assert.equal(CJK_RE.test(state.statusMessage), false, state.statusMessage);
    assert.match(state.statusMessage, /disabled|enabled/);
    tui.handleKeypress(state, " ", { name: "space" });
    assert.equal(CJK_RE.test(state.statusMessage), false, state.statusMessage);
    assert.match(state.statusMessage, /disabled|enabled/);
  } finally {
    cleanupDirs(dirs);
  }
});

test("T8b: parseTuiArgs supports --lang/--lang=, rejects bad values and keeps default key set", () => {
  const empty = tui.parseTuiArgs([]);
  assert.deepEqual(empty, { local: false, dir: null, help: false, error: null });
  assert.deepEqual(Object.keys(empty).sort(), ["dir", "error", "help", "local"]);

  const en = tui.parseTuiArgs(["--lang", "en"]);
  assert.equal(en.error, null);
  assert.equal(en.lang, "en");
  assert.equal(tui.parseTuiArgs(["--lang", "en-US"]).lang, "en");

  const zh = tui.parseTuiArgs(["--lang=zh"]);
  assert.equal(zh.error, null);
  assert.equal(zh.lang, "zh");

  const bad = tui.parseTuiArgs(["--lang", "bad"]);
  assert.ok(bad.error);
  assert.ok(bad.error.includes("bad"));
  assert.equal(bad.lang, undefined);
  assert.ok(tui.parseTuiArgs(["--lang=bad"]).error);
  assert.ok(tui.parseTuiArgs(["--lang"]).error);

  for (const token of [
    "Usage",
    "--local",
    "--theme",
    "--ascii",
    "--lang <zh|en>",
    "--lang=<x>",
    "ROUTER_TUI_LANG",
    "ROUTER_TUI_THEME",
    "ROUTER_TUI_GLYPHS",
    "NO_COLOR",
  ]) {
    assert.ok(tui.HELP_TEXT.includes(token), `HELP_TEXT missing ${token}`);
  }
});

test("T8b: createInitialState resolves lang priority from options, env, config and default", () => {
  const dirs = makeTempDirs("tui-i18n-priority");
  const { workDir, homeDir, cooldownFile } = dirs;
  try {
    fs.writeFileSync(
      path.join(homeDir, ".agent-router.json"),
      JSON.stringify({ tui: { lang: "en" } }),
      "utf8"
    );
    assert.equal(
      tui.createInitialState({ workDir, homeDir, cooldownFile, env: {} }).ui.lang,
      "en"
    );
    assert.equal(
      tui.createInitialState({
        workDir,
        homeDir,
        cooldownFile,
        env: { ROUTER_TUI_LANG: "zh" },
      }).ui.lang,
      "zh"
    );
    assert.equal(
      tui.createInitialState({
        workDir,
        homeDir,
        cooldownFile,
        lang: "en",
        env: { ROUTER_TUI_LANG: "zh" },
      }).ui.lang,
      "en"
    );
  } finally {
    cleanupDirs(dirs);
  }
});

test("T24 offload policy strings, badge, form and validation messages have no CJK leak in en", () => {
  const keys = [
    "hint.offloadPolicy",
    "help.offloadPolicy",
    "profiles.offloadBadge",
    "form.title.offloadPolicy",
    "form.field.offloadLineThreshold",
    "form.field.scoutReadLinesThreshold",
    "form.field.scoutReadFilesThreshold",
    "err.offloadLineThresholdInvalid",
    "err.scoutReadLinesInvalid",
    "err.scoutReadFilesInvalid",
    "status.offloadPolicySaved",
  ];
  for (const key of keys) {
    assert.ok(Object.prototype.hasOwnProperty.call(MESSAGES.zh, key), `zh ${key}`);
    assert.ok(Object.prototype.hasOwnProperty.call(MESSAGES.en, key), `en ${key}`);
    assert.equal(CJK_RE.test(MESSAGES.en[key]), false, `en CJK in ${key}`);
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "t24-i18n-work-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "t24-i18n-home-"));
  try {
    const state = tui.createInitialState({
      workDir,
      homeDir,
      cooldownFile: path.join(workDir, "cooldown.json"),
    });
    state.ui.lang = "en";
    state.activePresets = ["/tmp/p.preset.json"];
    state.presetCfg = { meta: { name: "p" } };
    const profilesEn = stripAnsi(renderScreen({ ...state, activeTab: "profiles" }, 160, 45, { ...state.ui }));
    assert.equal(profilesEn.match(CJK_RE), null);
    assert.ok(profilesEn.includes("Offload>=500L Scout>=3000L/5F"));

    tui.handleKeypress(state, "3", { name: "3" });
    tui.handleKeypress(state, "o", { name: "o" });
    assert.ok(state.modal && state.modal.purpose === "offload-policy");
    assert.equal(CJK_RE.test(state.modal.title), false);
    for (const field of state.modal.fields) {
      assert.equal(CJK_RE.test(field.label), false, `label CJK: ${field.label}`);
    }
    state.modal.fields.find((f) => f.key === "offloadLineThreshold").value = "299";
    tui.handleKeypress(state, "s", { name: "s", ctrl: true });
    assert.ok(state.modal);
    assert.equal(CJK_RE.test(state.modal.message), false, state.modal.message);
    const modalOut = stripAnsi(renderScreen(state, 120, 30, { ...state.ui }));
    assert.equal(modalOut.match(CJK_RE), null);

    state.modal = null;
    state.ui.lang = "zh";
    const profilesZh = stripAnsi(renderScreen({ ...state, activeTab: "profiles" }, 160, 45, { ...state.ui }));
    assert.ok(profilesZh.includes("外派>=500行 侦察>=3000行/5文件"));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
