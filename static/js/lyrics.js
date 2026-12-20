/**
 * Synced LRC lyrics parser and karaoke active-line lookup.
 */

const LRC_LINE_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

export function parseSyncedLyrics(lrcText) {
  if (!lrcText || typeof lrcText !== "string") return [];
  const entries = [];
  for (const rawLine of lrcText.split(/\r?\n/)) {
    const tags = [];
    LRC_LINE_RE.lastIndex = 0;
    let m;
    let lastEnd = 0;
    while ((m = LRC_LINE_RE.exec(rawLine)) !== null) {
      const mins = parseInt(m[1], 10);
      const secs = parseInt(m[2], 10);
      const fracRaw = m[3] || "0";
      const frac = parseInt(fracRaw, 10) / (fracRaw.length === 3 ? 1000 : fracRaw.length === 2 ? 100 : 10);
      tags.push(mins * 60 + secs + frac);
      lastEnd = LRC_LINE_RE.lastIndex;
    }
    if (!tags.length) continue;
    const text = rawLine.slice(lastEnd).trim();
    if (!text) continue;
    for (const timeSec of tags) {
      entries.push({ timeSec, text });
    }
  }
  entries.sort((a, b) => a.timeSec - b.timeSec);
  return entries;
}

export function findActiveLyricIndex(lines, currentSec) {
  if (!Array.isArray(lines) || lines.length === 0) return -1;
  let active = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].timeSec <= currentSec + 0.15) active = i;
    else break;
  }
  return active;
}
