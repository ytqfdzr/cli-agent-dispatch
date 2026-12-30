"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const RETRY_DELAYS_MS = [30, 80, 150];
const CMD_SHIM_MAX_BYTES = 4096;
const ALLOWED_SHIM_SET_VARS = new Set(["_prog", "dp0", "pathext"]);

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {}
}

function writeTextAtomic(filePath, text) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, text, "utf8");
    let lastError = null;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        const retryable = err && (err.code === "EPERM" || err.code === "EBUSY");
        if (!retryable || attempt >= RETRY_DELAYS_MS.length) {
          throw err;
        }
        sleepSync(RETRY_DELAYS_MS[attempt]);
      }
    }
    if (lastError) throw lastError;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

function writeJsonAtomic(filePath, data) {
  writeTextAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function killChildProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {}
    return;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
}

function checkBinExists(bin) {
  if (bin && fs.existsSync(bin)) {
    try {
      if (fs.statSync(bin).isFile()) return path.resolve(bin);
    } catch {}
  }
  const checker = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(checker, [bin], { encoding: "utf8", shell: false });
  if (res.status !== 0 || !res.stdout) return null;
  const lines = res.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  if (process.platform === "win32") {
    return lines.find((line) => /\.(exe|cmd|bat|com)$/i.test(line)) || lines[0];
  }
  return lines[0];
}

function escapeCmdArg(arg) {
  const s = String(arg).replace(/[\r\n]+/g, " ");
  if (!/[\s&|<>^()%!"]/.test(s)) return s;
  const escaped = s.replace(/"/g, '\\"').replace(/%/g, "%%");
  return `"${escaped}"`;
}

function resolveScriptCandidate(dir, scriptExpr) {
  const cleaned = String(scriptExpr || "").trim();
  if (!cleaned) return null;
  const stripped = cleaned
    .replace(/^(?:%dp0%|%~dp0)[\\/]?/i, "")
    .replace(/[\\/]+/g, path.sep);
  if (!stripped) return null;
  if (path.isAbsolute(stripped)) return path.resolve(stripped);
  return path.resolve(dir, stripped);
}

function buildShimResult(dir, scriptPath) {
  if (!scriptPath) return null;
  try {
    if (!fs.existsSync(scriptPath) || !fs.statSync(scriptPath).isFile()) return null;
  } catch {
    return null;
  }
  let nodeBin = process.execPath;
  const siblingNode = path.join(dir, "node.exe");
  try {
    if (fs.existsSync(siblingNode) && fs.statSync(siblingNode).isFile()) {
      nodeBin = siblingNode;
    }
  } catch {}
  return { nodeBin, scriptPath };
}

function unwrapNpmCmdShim(cmdFilePath, opts = {}) {
  if (!cmdFilePath) return null;
  const options = isPlainObject(opts) ? opts : {};
  const maxBytes =
    Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? options.maxBytes
      : CMD_SHIM_MAX_BYTES;
  let content = "";
  try {
    const st = fs.statSync(cmdFilePath);
    if (!st.isFile() || st.size === 0) return null;
    const readLen = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(readLen);
    const fd = fs.openSync(cmdFilePath, "r");
    try {
      fs.readSync(fd, buf, 0, readLen, 0);
    } finally {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    content = buf.toString("utf8");
  } catch {
    return null;
  }
  if (!content || !/%\*/.test(content)) return null;

  // Standard cmd-shim only sets _prog / dp0 / PATHEXT; any other SET means a custom .cmd.
  const setRe = /\bSET\s+"?([^"\s=]+)"?\s*=/gi;
  let setMatch;
  while ((setMatch = setRe.exec(content)) !== null) {
    const varName = String(setMatch[1] || "").toLowerCase();
    if (!ALLOWED_SHIM_SET_VARS.has(varName)) return null;
  }

  const dir = path.dirname(path.resolve(cmdFilePath));

  // Variant A: "%_prog%"  "%dp0%\path\to\entry.js" %*
  const progMatch = /"%_prog%"\s+"(%dp0%[\\/][^"]+)"\s+%\*/i.exec(content);
  if (progMatch) {
    const scriptPath = resolveScriptCandidate(dir, progMatch[1]);
    return buildShimResult(dir, scriptPath);
  }

  // Variant B: "%~dp0\path\to\entry.js" %*  (corepack-style shim)
  const dp0Match = /"%~dp0[\\/]([^"]+)"\s+%\*/i.exec(content);
  if (dp0Match) {
    const scriptPath = path.resolve(dir, dp0Match[1].replace(/[\\/]+/g, path.sep));
    return buildShimResult(dir, scriptPath);
  }

  return null;
}

function resolveSpawnSpec(cmd, args, platform = process.platform, binResolver = checkBinExists) {
  const safeArgs = Array.isArray(args) ? args : [];
  if (platform !== "win32") {
    return { cmd, args: safeArgs, shell: false };
  }
  let resolvedPath = null;
  if (cmd && typeof cmd === "string") {
    try {
      if (fs.existsSync(cmd) && fs.statSync(cmd).isFile()) {
        resolvedPath = path.resolve(cmd);
      }
    } catch {}
  }
  if (!resolvedPath && typeof binResolver === "function") {
    try {
      resolvedPath = binResolver(cmd);
    } catch {
      resolvedPath = null;
    }
  }
  if (resolvedPath && /\.(exe|com)$/i.test(resolvedPath)) {
    return { cmd: resolvedPath, args: safeArgs, shell: false };
  }
  if (resolvedPath && /\.(cmd|bat)$/i.test(resolvedPath)) {
    const shim = unwrapNpmCmdShim(resolvedPath);
    if (shim) {
      return { cmd: shim.nodeBin, args: [shim.scriptPath, ...safeArgs], shell: false };
    }
  }
  const quotedLine = `"${[escapeCmdArg(resolvedPath || cmd), ...safeArgs.map(escapeCmdArg)].join(" ")}"`;
  return {
    cmd: process.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", quotedLine],
    shell: false,
    windowsVerbatimArguments: true,
  };
}

module.exports = {
  isPlainObject,
  sleepSync,
  writeTextAtomic,
  writeJsonAtomic,
  killChildProcessTree,
  checkBinExists,
  escapeCmdArg,
  unwrapNpmCmdShim,
  resolveSpawnSpec,
};
