"use strict";

const SYNC_START = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";

function createFrameRenderer() {
  let prevLines = null;
  let prevCols = 0;
  let prevRows = 0;

  function reset() {
    prevLines = null;
    prevCols = 0;
    prevRows = 0;
  }

  function render(lines, cols, rows) {
    const next = Array.isArray(lines) ? lines.slice() : [];
    if (prevLines === null || cols !== prevCols || rows !== prevRows) {
      prevLines = next;
      prevCols = cols;
      prevRows = rows;
      return { full: true, framed: next.join("\r\n") };
    }
    let patch = "";
    const max = Math.max(next.length, prevLines.length);
    for (let i = 0; i < max; i++) {
      const line = i < next.length ? next[i] : "";
      const old = i < prevLines.length ? prevLines[i] : null;
      if (line !== old) {
        patch += `\x1b[${i + 1};1H${line}\x1b[0m`;
      }
    }
    prevLines = next;
    if (patch) patch = `${SYNC_START}${patch}${SYNC_END}`;
    return { full: false, patch };
  }

  return { render, reset };
}

module.exports = { createFrameRenderer };
