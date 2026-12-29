"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  stripAnsi,
  displayWidth,
  renderScreen,
} = require("../tools/lib/screen.js");

const { createInitialState, refreshState } = require("../tools/tui.js");

const presetDefaultPath = path.resolve(__dirname, "../presets/default.preset.json");

const THEMES = ["mono", "dark", "light"];
const GLYPHS = ["ascii", "unicode"];
const SIZES = [
  [40, 10],
  [76, 16],
  [80, 24],
  [120, 30],
  [160, 45],
];

const COLOR_RE = /\x1b\[(3\d|4\d|9\d|10\d)(;|m)/;
const FORBIDDEN_ASCII_RE = /[╭╮╰╯─│●○▸☑☐⊘█░…→★]/;

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildState(workDir, homeDir, cooldownFile) {
  const state = createInitialState({ workDir, homeDir, cooldownFile });
  fs.writeFileSync(
    path.join(homeDir, ".agent-router.json"),
    JSON.stringify({
      extends: presetDefaultPath,
      disabledClis: ["qoder"],
      disabledModels: ["step-5"],
      adapters: { codebuddy: { bin: "C:/my/codebuddy.cmd" } },
      models: {
        "my-local-model": {
          description: "本地模型",
          tier: "low",
          reasoningEffort: "high",
          contextWindow: "200k",
        },
      },
      lanes: {
        "custom-lane": {
          description: "自定义泳道",
          maxTurns: 8,
          candidates: ["minimax-m4"],
        },
      },
      profiles: { quality: { description: "本地覆盖质量策略" } },
    }),
    "utf8"
  );
  fs.mkdirSync(path.join(workDir, ".specs"), { recursive: true });
  fs.writeFileSync(
    path.join(workDir, ".specs", "router.config.json"),
    JSON.stringify({
      models: { "project-model": { description: "项目模型", tier: "mid" } },
      lanes: { main: { maxTurns: 12 } },
    }),
    "utf8"
  );
  refreshState(state);
  state.cooldowns = {
    "codebuddy:*": Date.now() + 120000,
    "qoder:MiniMax-M4": Date.now() + 45000,
  };
  state.probeCache = {
    codebuddy: { resolvedPath: "C:/bin/codebuddy.cmd", version: "1.0.0", status: "PASS" },
  };
  state.trustTargetDir = workDir;
  state.trustEntries = [
    {
      id: "codebuddy",
      supported: true,
      exactTrusted: true,
      trusted: true,
      exists: true,
      displayConfigPath: path.join(homeDir, ".codebuddy", "settings.json"),
      configPath: path.join(homeDir, ".codebuddy", "settings.json"),
    },
    {
      id: "qoder",
      supported: true,
      exactTrusted: false,
      trusted: true,
      exists: false,
      inheritedFrom: "/parent",
      displayConfigPath: path.join(homeDir, ".qoder", "settings.json"),
      configPath: path.join(homeDir, ".qoder", "settings.json"),
    },
    {
      id: "codearts",
      supported: true,
      exactTrusted: false,
      trusted: false,
      exists: false,
      displayConfigPath: path.join(homeDir, ".codearts", "settings.json"),
      configPath: path.join(homeDir, ".codearts", "settings.json"),
    },
    {
      id: "broken",
      supported: true,
      error: "JSON 解析失败",
      exists: true,
      displayConfigPath: path.join(homeDir, ".broken", "settings.json"),
      configPath: path.join(homeDir, ".broken", "settings.json"),
    },
    {
      id: "unsupported-cli",
      supported: false,
      unsupportedReason: "不支持",
    },
  ];
  state.trustSelected = { codebuddy: true, qoder: true };
  state.trustLastResults = [
    { id: "codebuddy", status: "OK" },
    { id: "qoder", status: "SKIP" },
    { id: "codearts", status: "FAIL", message: "写入失败" },
  ];
  return state;
}

function makeViews(state) {
  const views = [];
  const snap = () => JSON.parse(JSON.stringify({ ...state, modal: null }));

  const base = snap();

  const tab1 = { ...base, activeTab: "platforms", subView: null, modal: null };
  views.push({ name: "tab1", state: tab1 });

  views.push({
    name: "tab1-mapping",
    state: { ...base, activeTab: "platforms", subView: "mapping", selAdapter: 0, selMapping: 1, modal: null },
  });

  views.push({
    name: "tab2-lanes-wide",
    state: { ...base, activeTab: "models", laneMode: "lanes", selLane: 1, selCandidate: 0, laneFocus: "right", modal: null },
  });

  views.push({
    name: "tab2-lanes-narrow",
    state: { ...base, activeTab: "models", laneMode: "lanes", selLane: 0, selCandidate: 1, laneFocus: "left", modal: null },
  });

  views.push({
    name: "tab2-catalog",
    state: { ...base, activeTab: "models", laneMode: "catalog", selCatalog: 2, modal: null },
  });

  views.push({
    name: "tab3",
    state: { ...base, activeTab: "profiles", profileFocus: "profiles", modal: null },
  });

  views.push({
    name: "tab3-cooldowns",
    state: { ...base, activeTab: "profiles", profileFocus: "cooldowns", modal: null },
  });

  views.push({
    name: "tab4",
    state: { ...base, activeTab: "trust", selTrust: 1, modal: null },
  });

  views.push({
    name: "modal-form",
    state: {
      ...base,
      activeTab: "platforms",
      modal: {
        type: "form",
        title: "编辑平台: codebuddy 中文表单",
        fields: [
          { key: "name", label: "名称(平台键)", value: "codebuddy", type: "text" },
          { key: "bin", label: "可执行命令", value: "codebuddy", type: "text" },
          {
            key: "positionalPrompt",
            label: "positionalPrompt",
            value: true,
            type: "enum",
            options: [true, false],
          },
          { key: "probeModel", label: "探活模型", value: "deepseek-中文", type: "text" },
        ],
        focusIndex: 3,
        editing: true,
      },
    },
  });

  views.push({
    name: "modal-probe-running",
    state: {
      ...base,
      activeTab: "platforms",
      modal: {
        type: "probe",
        phase: "running",
        adapterName: "mock-cli",
        probeModel: "中文模型",
        elapsedMs: 1234,
        result: null,
      },
    },
  });

  for (const status of ["PASS", "WARN", "FAIL"]) {
    views.push({
      name: `modal-probe-${status}`,
      state: {
        ...base,
        activeTab: "platforms",
        modal: {
          type: "probe",
          phase: "result",
          adapterName: "mock-cli",
          probeModel: "中文模型",
          result: {
            status,
            stage: "probe",
            reason: `探活结果 ${status}: 中英文混合说明`,
            durationMs: 1234,
            resolvedModel: "mapped-real-model",
            commandPreview: 'node mock.js --model mapped-real-model "Reply with OK only"',
            stdoutSnippet: status === "PASS" ? "OK mapped-real-model" : "",
            stderrSnippet: status === "PASS" ? "" : "429 rate limit exceeded 中文错误",
          },
        },
      },
    });
  }

  views.push({
    name: "modal-confirm",
    state: {
      ...base,
      activeTab: "trust",
      modal: {
        type: "confirm",
        title: "确认批量添加目录信任",
        lines: ["将信任以下目录:", "  codebuddy -> /tmp/x", "  qoder -> /tmp/x"],
      },
    },
  });

  views.push({
    name: "modal-select",
    state: {
      ...base,
      activeTab: "platforms",
      modal: {
        type: "select",
        purpose: "adapter-preset",
        title: "新增 CLI 平台：选择预设",
        items: [
          { key: "opencode", label: "OpenCode", bin: "opencode" },
          { key: "codebuddy", label: "CodeBuddy", bin: "codebuddy" },
          { key: "qoder", label: "Qoder", bin: "qoder" },
          { key: "codearts", label: "Huawei CodeArts", bin: "codearts" },
          { key: "claude", label: "Claude Code", bin: "claude" },
          { key: "codex", label: "Codex CLI", bin: "codex" },
          { key: "custom", label: "自定义 CLI", labelKey: "preset.custom.label", bin: "custom-cli" },
        ],
        focusIndex: 2,
        defaultRows: 7,
      },
    },
  });

  views.push({
    name: "modal-help",
    state: {
      ...base,
      activeTab: "platforms",
      modal: { type: "help", title: "快捷键帮助" },
    },
  });

  return views;
}

function assertGeometry(label, output, cols, rows) {
  const lines = output.split("\n");
  assert.equal(lines.length, rows, `${label}: lines ${lines.length} != rows ${rows}`);
  for (let i = 0; i < lines.length; i++) {
    const w = displayWidth(stripAnsi(lines[i]));
    assert.equal(w, cols, `${label}: line ${i} width ${w} != cols ${cols}: ${lines[i]}`);
  }
}

test("renderScreen geometry is exact for every theme/glyph/size/view", () => {
  const workDir = makeTempDir("tui-screen-theme-work-");
  const homeDir = makeTempDir("tui-screen-theme-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    const state = buildState(workDir, homeDir, cooldownFile);
    const views = makeViews(state);
    for (const theme of THEMES) {
      for (const glyphs of GLYPHS) {
        for (const [cols, rows] of SIZES) {
          for (const view of views) {
            const label = `${view.name} ${theme}/${glyphs} @ ${cols}x${rows}`;
            const output = renderScreen(view.state, cols, rows, { theme, glyphs, tick: 3 });
            assertGeometry(label, output, cols, rows);
          }
        }
      }
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("renderScreen never throws on tiny sizes", () => {
  const workDir = makeTempDir("tui-screen-tiny-work-");
  const homeDir = makeTempDir("tui-screen-tiny-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    const state = buildState(workDir, homeDir, cooldownFile);
    const views = makeViews(state);
    const tiny = [
      [20, 1],
      [20, 2],
      [20, 6],
      [24, 3],
      [30, 4],
      [40, 6],
      [1, 1],
      [5, 5],
    ];
    for (const [cols, rows] of tiny) {
      for (const view of views) {
        for (const theme of THEMES) {
          for (const glyphs of GLYPHS) {
            const label = `${view.name} ${theme}/${glyphs} @ ${cols}x${rows}`;
            const output = renderScreen(view.state, cols, rows, { theme, glyphs });
            const lines = output.split("\n");
            assert.ok(lines.length <= rows, `${label}: ${lines.length} > ${rows}`);
            for (const line of lines) {
              assert.ok(
                displayWidth(stripAnsi(line)) <= cols,
                `${label}: width overflow`
              );
            }
          }
        }
      }
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("mono theme emits no color codes", () => {
  const workDir = makeTempDir("tui-screen-mono-work-");
  const homeDir = makeTempDir("tui-screen-mono-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    const state = buildState(workDir, homeDir, cooldownFile);
    const views = makeViews(state);
    for (const glyphs of GLYPHS) {
      for (const [cols, rows] of SIZES) {
        for (const view of views) {
          const output = renderScreen(view.state, cols, rows, { theme: "mono", glyphs });
          assert.equal(
            COLOR_RE.test(output),
            false,
            `${view.name} ${glyphs} @ ${cols}x${rows} contains a color code`
          );
        }
      }
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("ascii glyphs emit no unicode box drawing characters", () => {
  const workDir = makeTempDir("tui-screen-ascii-work-");
  const homeDir = makeTempDir("tui-screen-ascii-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    const state = buildState(workDir, homeDir, cooldownFile);
    const views = makeViews(state);
    for (const theme of THEMES) {
      for (const [cols, rows] of SIZES) {
        for (const view of views) {
          const output = renderScreen(view.state, cols, rows, { theme, glyphs: "ascii" });
          const plain = stripAnsi(output);
          const hit = plain.match(FORBIDDEN_ASCII_RE);
          assert.equal(
            hit,
            null,
            `${view.name} ${theme} @ ${cols}x${rows} contains forbidden glyph ${hit && hit[0]}`
          );
        }
      }
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("modals overlay the dimmed background tab instead of replacing it", () => {
  const workDir = makeTempDir("tui-screen-overlay-work-");
  const homeDir = makeTempDir("tui-screen-overlay-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    const state = buildState(workDir, homeDir, cooldownFile);
    const views = makeViews(state);
    const modalViews = views.filter((v) => v.name.startsWith("modal-"));
    for (const view of modalViews) {
      for (const [cols, rows] of [
        [120, 30],
        [160, 45],
      ]) {
        const output = renderScreen(view.state, cols, rows, { theme: "mono", glyphs: "ascii" });
        const plain = stripAnsi(output);
        assert.ok(
          plain.includes("CLI Adapters") || plain.includes("Folder Trust"),
          `${view.name} @ ${cols}x${rows}: background tab title missing`
        );
      }
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("constraint 4 substrings survive in mono+ascii and dark+unicode", () => {
  const workDir = makeTempDir("tui-screen-sub-work-");
  const homeDir = makeTempDir("tui-screen-sub-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    const state = buildState(workDir, homeDir, cooldownFile);

    // no-preset state
    const bareWork = makeTempDir("tui-screen-bare-work-");
    const bareHome = makeTempDir("tui-screen-bare-home-");
    const bare = createInitialState({
      workDir: bareWork,
      homeDir: bareHome,
      cooldownFile: path.join(bareWork, "cooldown.json"),
    });

    const variants = [
      { theme: "mono", glyphs: "ascii", strip: false },
      { theme: "dark", glyphs: "unicode", strip: true },
    ];

    for (const v of variants) {
      const opts = { theme: v.theme, glyphs: v.glyphs };
      const norm = (out) => (v.strip ? stripAnsi(out) : out);

      const noPresetOut = norm(renderScreen({ ...bare, activeTab: "profiles" }, 120, 30, opts));
      assert.ok(noPresetOut.includes("Active Preset:"), `${v.theme}: Active Preset:`);
      assert.ok(
        noPresetOut.includes("No Preset (press 3 -> i to import)"),
        `${v.theme}: No Preset hint`
      );

      const presetOut = norm(renderScreen({ ...state, activeTab: "profiles" }, 120, 30, opts));
      assert.ok(
        presetOut.includes("Active Preset: default-cn-multi-cli (1)"),
        `${v.theme}: Active Preset label`
      );

      const errState = { ...state, activeTab: "profiles", presetError: "定位包未找到" };
      const errOut = norm(renderScreen(errState, 120, 30, opts));
      assert.ok(errOut.includes("Preset Error:"), `${v.theme}: Preset Error:`);
      assert.ok(errOut.includes("!PRESET"), `${v.theme}: !PRESET`);

      const alertState = {
        ...state,
        activeTab: "platforms",
        rawError: "Unexpected token",
        shadowWarning: "项目级配置覆盖 lanes.main",
        presetError: "定位包未找到",
      };
      const alertOut = norm(renderScreen(alertState, 120, 30, opts));
      assert.ok(alertOut.includes("!RAW-JSON"), `${v.theme}: !RAW-JSON`);
      assert.ok(alertOut.includes("!SHADOW"), `${v.theme}: !SHADOW`);
      assert.ok(alertOut.includes("!PRESET"), `${v.theme}: !PRESET`);

      // source tags across the four surfaces
      const tagged = buildTaggedState(state);
      const tagViews = [
        { name: "platforms", s: { ...tagged, activeTab: "platforms", subView: null, modal: null } },
        { name: "lanes", s: { ...tagged, activeTab: "models", laneMode: "lanes", modal: null } },
        { name: "catalog", s: { ...tagged, activeTab: "models", laneMode: "catalog", modal: null } },
        { name: "profiles", s: { ...tagged, activeTab: "profiles", modal: null } },
      ];
      for (const tv of tagViews) {
        const out = norm(renderScreen(tv.s, 120, 30, opts));
        for (const tag of ["[preset]", "[user]", "[project]", "[fw]"]) {
          assert.ok(out.includes(tag), `${v.theme}/${tv.name}: missing ${tag}`);
        }
      }
    }

    fs.rmSync(bareWork, { recursive: true, force: true });
    fs.rmSync(bareHome, { recursive: true, force: true });
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

function buildTaggedState(state) {
  const mk = (prefix) => ({
    adapters: {
      [`${prefix}-cli`]: { bin: `${prefix}-cli`, attachFlag: "--attach", models: { [`${prefix}-model`]: `${prefix}-real` } },
    },
    models: {
      [`${prefix}-model`]: {
        description: `${prefix} 模型`,
        tier: "mid",
        reasoningEffort: "medium",
        contextWindow: "400k",
      },
    },
    lanes: {
      [`${prefix}-lane`]: { description: `${prefix} 泳道`, candidates: [`${prefix}-model`] },
    },
    profiles: {
      [`${prefix}-profile`]: { poolPriority: ["codebuddy"], allowedTiers: ["mid"] },
    },
  });

  const projectRaw = mk("project");
  const globalRaw = mk("user");
  const presetCfg = mk("preset");
  const frameworkCfg = mk("fw");

  const mergedCfg = {
    defaultProfile: "fw-profile",
    defaultCliPriority: ["project-cli", "user-cli", "preset-cli", "fw-cli"],
    adapters: {
      ...projectRaw.adapters,
      ...globalRaw.adapters,
      ...presetCfg.adapters,
      ...frameworkCfg.adapters,
    },
    models: {
      ...projectRaw.models,
      ...globalRaw.models,
      ...presetCfg.models,
      ...frameworkCfg.models,
    },
    lanes: {
      ...projectRaw.lanes,
      ...globalRaw.lanes,
      ...presetCfg.lanes,
      ...frameworkCfg.lanes,
    },
    profiles: {
      ...projectRaw.profiles,
      ...globalRaw.profiles,
      ...presetCfg.profiles,
      ...frameworkCfg.profiles,
    },
    meta: { name: "default-cn-multi-cli" },
  };

  return {
    ...state,
    mergedCfg,
    projectRaw,
    globalRaw,
    presetCfg,
    frameworkCfg,
    activePresets: [presetDefaultPath],
    presetError: null,
    rawError: null,
    shadowWarning: null,
    cooldowns: {},
    selAdapter: 0,
    selLane: 0,
    selCandidate: 0,
    selCatalog: 0,
    selProfile: 0,
    selCooldown: 0,
    laneFocus: "left",
    profileFocus: "profiles",
  };
}

test("T24 Tab3 offload badge shares Active Preset row and keeps exact geometry", () => {
  const workDir = makeTempDir("t24-geom-work-");
  const homeDir = makeTempDir("t24-geom-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    for (const lang of ["zh", "en"]) {
      const state = createInitialState({ workDir, homeDir, cooldownFile });
      state.ui.lang = lang;
      state.activeTab = "profiles";
      state.activePresets = ["/tmp/p.preset.json"];
      state.presetCfg = { meta: { name: "p" } };
      for (const [cols, rows] of SIZES) {
        const out = renderScreen(state, cols, rows, { theme: "mono", glyphs: "unicode" });
        const lines = out.split("\n");
        assert.equal(lines.length, rows, `${lang} ${cols}x${rows} line count`);
        for (const line of lines) {
          assert.equal(displayWidth(stripAnsi(line)), cols, `${lang} ${cols}x${rows} width`);
        }
        if (cols >= 76) {
          const activeLine = stripAnsi(out).split("\n").find((l) => l.includes("Active Preset:"));
          assert.ok(activeLine, "Active Preset line exists");
          if (lang === "zh") assert.ok(activeLine.includes("外派>=500行"));
          else assert.ok(activeLine.includes("Offload>=500L Scout>=3000L/5F"));
        }
      }
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
