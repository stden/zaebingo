import test from "node:test";
import assert from "node:assert/strict";
import { findActiveLyricIndex, parseSyncedLyrics } from "../static/js/lyrics.js";

test("parseSyncedLyrics parses single/multi-tag LRC lines, fractions, and sorts by time", () => {
  assert.deepEqual(parseSyncedLyrics(""), []);
  assert.deepEqual(parseSyncedLyrics(null), []);

  const sample = [
    "[ti:Dancing Queen]",
    "[00:05.00]   ",
    "[00:12.5] Half second tenth",
    "[00:02.25] Early line",
    "[00:15.125][00:30:10] Chorus repeated",
  ].join("\n");

  const parsed = parseSyncedLyrics(sample);
  assert.equal(parsed.length, 4);
  assert.equal(parsed[0].text, "Early line");
  assert.ok(Math.abs(parsed[0].timeSec - 2.25) < 1e-6);
  assert.ok(Math.abs(parsed[1].timeSec - 12.5) < 1e-6);
  assert.ok(Math.abs(parsed[2].timeSec - 15.125) < 1e-6);
  assert.ok(Math.abs(parsed[3].timeSec - 30.1) < 1e-6);
});

test("findActiveLyricIndex handles empty, pre-intro, active line, and end of track", () => {
  assert.equal(findActiveLyricIndex([], 5), -1);
  const lines = [
    { timeSec: 5, text: "L1" },
    { timeSec: 12, text: "L2" },
    { timeSec: 20, text: "L3" },
  ];
  assert.equal(findActiveLyricIndex(lines, 1.0), -1);
  assert.equal(findActiveLyricIndex(lines, 4.9), 0);
  assert.equal(findActiveLyricIndex(lines, 13.5), 1);
  assert.equal(findActiveLyricIndex(lines, 45.0), 2);
});
