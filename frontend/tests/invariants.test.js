import { describe, expect, it } from "vitest";
import {
  CENTER_4X9_INDICES,
  CROSS_5X5_INDICES,
  PRIZE_COUNT,
  evaluateCard,
  getPrizeLedger,
} from "../src/lib/bingo.js";
import { findMatchesAcrossCards, matchScore } from "../src/lib/matcher.js";
import { buildPdfFromJpegs } from "../src/lib/pdf.js";
import { findActiveLyricIndex, parseSyncedLyrics } from "../src/lib/lyrics.js";
import { normalizeImportedCard, parseSongList } from "../src/lib/share.js";
import { createCard } from "../src/lib/storage.js";

function filledCard(name, rows, cols) {
  const card = createCard(name, rows, cols);
  for (let i = 0; i < rows * cols; i++) {
    card.cells[i] = {
      artist: `Artist ${i}`,
      title: `Song ${i}`,
      raw: `Artist ${i} — Song ${i}`,
      marked: false,
    };
  }
  return card;
}

describe("bingo official rules & ledger invariants", () => {
  it("evaluates every 4x9 column, row, center subset, and blank-cell invariant", () => {
    // Every column 0..9 wins `column`
    for (let c = 0; c < 9; c++) {
      const card = filledCard("Personal", 4, 9);
      for (let r = 0; r < 4; r++) card.cells[r * 9 + c].marked = true;
      const res = evaluateCard(card);
      expect(res.isBingo).toBe(true);
      expect(res.completedWins.some((w) => w.ruleId === "column")).toBe(true);
    }

    // Every row 0..4 wins `row`
    for (let r = 0; r < 4; r++) {
      const card = filledCard("Personal", 4, 9);
      for (let c = 0; c < 9; c++) card.cells[r * 9 + c].marked = true;
      const res = evaluateCard(card);
      expect(res.isBingo).toBe(true);
      expect(res.completedWins.some((w) => w.ruleId === "row")).toBe(true);
    }

    // Center D2-F3: all 6 wins, every 5-of-6 subset has missing === 1 and 0 wins
    const fullCenter = filledCard("Personal", 4, 9);
    for (const idx of CENTER_4X9_INDICES) fullCenter.cells[idx].marked = true;
    const centerRes = evaluateCard(fullCenter);
    expect(centerRes.isBingo).toBe(true);
    expect(centerRes.completedWins.some((w) => w.ruleId === "center")).toBe(true);

    for (const dropIdx of CENTER_4X9_INDICES) {
      const card = filledCard("Personal", 4, 9);
      for (const idx of CENTER_4X9_INDICES) {
        if (idx !== dropIdx) card.cells[idx].marked = true;
      }
      const res = evaluateCard(card);
      expect(res.isBingo).toBe(false);
      const centerRule = res.byRule.find((r) => r.id === "center");
      expect(centerRule.bestLine.missing.length).toBe(1);
    }

    // Blank-cell invariant across all 36 cells of 4x9
    for (let blankIdx = 0; blankIdx < 36; blankIdx++) {
      const card = filledCard("Personal", 4, 9);
      for (const cell of card.cells) cell.marked = true;
      card.cells[blankIdx] = { artist: "", title: "", raw: "", marked: true };
      const res = evaluateCard(card);
      const fullRule = res.byRule.find((r) => r.id === "full");
      expect(fullRule.completedCount).toBe(0);
      expect(fullRule.bestLine.missing.length).toBe(1);
    }
  });

  it("evaluates 5x5 team rules, cross subsets, and blank cells", () => {
    for (let r = 0; r < 5; r++) {
      const card = filledCard("Team", 5, 5);
      for (let c = 0; c < 5; c++) card.cells[r * 5 + c].marked = true;
      expect(evaluateCard(card).isBingo).toBe(false);
    }
    for (let c = 0; c < 5; c++) {
      const card = filledCard("Team", 5, 5);
      for (let r = 0; r < 5; r++) card.cells[r * 5 + c].marked = true;
      expect(evaluateCard(card).isBingo).toBe(false);
    }

    const fullCross = filledCard("Team", 5, 5);
    for (const idx of CROSS_5X5_INDICES) fullCross.cells[idx].marked = true;
    expect(evaluateCard(fullCross).completedWins.some((w) => w.ruleId === "cross")).toBe(true);

    for (const dropIdx of CROSS_5X5_INDICES) {
      const card = filledCard("Team", 5, 5);
      for (const idx of CROSS_5X5_INDICES) {
        if (idx !== dropIdx) card.cells[idx].marked = true;
      }
      const res = evaluateCard(card);
      expect(res.isBingo).toBe(false);
      expect(res.byRule.find((r) => r.id === "cross").bestLine.missing.length).toBe(1);
    }

    for (let blankIdx = 0; blankIdx < 25; blankIdx++) {
      const card = filledCard("Team", 5, 5);
      for (const cell of card.cells) cell.marked = true;
      card.cells[blankIdx] = { artist: "", title: "", raw: "", marked: true };
      const fullRule = evaluateCard(card).byRule.find((r) => r.id === "full");
      expect(fullRule.completedCount).toBe(0);
      expect(fullRule.bestLine.missing.length).toBe(1);
    }
  });

  it("conserves total prize counts across ledger bitmasks", () => {
    const masks = [
      Array(PRIZE_COUNT).fill(false),
      Array(PRIZE_COUNT).fill(true),
      [true, false, true, false, true, true, false, false, true, false, true, false, true],
      [true, true, true, true, false, false, false, false, false, false, true, true, false],
    ];
    for (const mask of masks) {
      const ledger = getPrizeLedger(mask);
      expect(ledger.totalCount).toBe(PRIZE_COUNT);
      expect(ledger.totalClaimed + ledger.totalRemaining).toBe(PRIZE_COUNT);
      const sumClaimed = ledger.rules.reduce((acc, r) => acc + r.claimed, 0);
      const sumRemaining = ledger.rules.reduce((acc, r) => acc + r.remaining, 0);
      expect(sumClaimed + sumRemaining).toBe(PRIZE_COUNT);
      expect(sumClaimed).toBe(ledger.totalClaimed);
      expect(sumRemaining).toBe(ledger.totalRemaining);
    }
  });
});

describe("matcher transliteration & bounds invariants", () => {
  it("scores RU/EN phonetic pairs high and keeps scores inside [0, 1]", () => {
    const pairs = [
      ["ABBA", "Dancing Queen", "АББА", "Дэнсинг Квин"],
      ["Кино", "Группа крови", "Kino", "Gruppa krovi"],
      ["Максим", "Знаешь ли ты", "Maksim", "Znaesh li ty"],
    ];
    for (const [a1, t1, a2, t2] of pairs) {
      expect(matchScore(t1, a1, t2, a2)).toBeGreaterThanOrEqual(0.7);
    }

    const extremes = [
      ["", "", "", ""],
      ["!!!", "???", "---", "..."],
      ["🎵🔥", "💃", "🎵🔥", "💃"],
      ["a".repeat(200), "b".repeat(200), "a".repeat(190), "b".repeat(210)],
    ];
    for (const [t1, a1, t2, a2] of extremes) {
      const s = matchScore(t1, a1, t2, a2);
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThanOrEqual(1);
    }
  });

  it("returns sorted matches >= threshold with valid coordinates", () => {
    const c1 = filledCard("C1", 4, 9);
    c1.cells[0] = { artist: "ABBA", title: "Dancing Queen", raw: "ABBA — Dancing Queen", marked: false };
    c1.cells[10] = { artist: "Other", title: "Dancing Queen", raw: "Other — Dancing Queen", marked: false };
    const threshold = 0.62;
    const matches = findMatchesAcrossCards([c1], "Dancing Queen", "ABBA", threshold);
    expect(matches.length).toBe(2);
    for (let i = 0; i < matches.length; i++) {
      expect(matches[i].score).toBeGreaterThanOrEqual(threshold);
      expect(matches[i].coord).toMatch(/^[A-I][1-4]$/);
      if (i > 0) expect(matches[i - 1].score).toBeGreaterThanOrEqual(matches[i].score);
    }
  });
});

describe("pdf 1.4 byte-level xref structural validity", () => {
  it("produces valid %PDF-1.4 header, /Count, %%EOF, and exact xref byte offsets", () => {
    const decoder = new TextDecoder("latin1");
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);

    for (const pageCount of [1, 2, 16]) {
      const pages = Array.from({ length: pageCount }, () => ({
        jpegBytes: jpeg,
        imgWidth: 1200,
        imgHeight: 800,
        pageWidthPt: 841.89,
        pageHeightPt: 595.28,
      }));
      const bytes = buildPdfFromJpegs(pages);
      const text = decoder.decode(bytes);

      expect(text.startsWith("%PDF-1.4\n")).toBe(true);
      expect(text.trimEnd().endsWith("%%EOF")).toBe(true);
      expect(text).toContain(`/Count ${pageCount} >>`);

      const xrefIdx = text.lastIndexOf("\nxref\n") + 1;
      expect(xrefIdx).toBeGreaterThan(0);
      const xrefLines = text.slice(xrefIdx).split("\n");
      const sizeMatch = xrefLines[1].match(/^0 (\d+)$/);
      expect(sizeMatch).not.toBeNull();
      const objCount = Number(sizeMatch[1]);
      expect(objCount).toBe(3 + pageCount * 3);

      for (let id = 1; id < objCount; id++) {
        const line = xrefLines[2 + id];
        const m = line.match(/^(\d{10}) 00000 n $/);
        expect(m).not.toBeNull();
        const offset = Number(m[1]);
        const expected = `${id} 0 obj\n`;
        const slice = decoder.decode(bytes.slice(offset, offset + expected.length));
        expect(slice).toBe(expected);
      }
    }
  });
});

describe("lyrics parser & share normalization invariants", () => {
  it("sorts out-of-order and multi-timestamp LRC lines and keeps lookup monotonic", () => {
    const lrc = [
      "[01:00.00] Late line",
      "[00:10.00][00:30.00] Chorus",
      "[00:05.50] Intro",
      "[02:15.25] Outro",
    ].join("\n");
    const parsed = parseSyncedLyrics(lrc);
    expect(parsed.map((l) => l.timeSec)).toEqual([5.5, 10, 30, 60, 135.25]);

    let prev = -1;
    for (let t = 0; t <= 300; t++) {
      const idx = findActiveLyricIndex(parsed, t);
      expect(idx).toBeGreaterThanOrEqual(prev);
      prev = idx;
    }
  });

  it("normalizes CRLF/tab/semicolon song lists while preserving empty slots and clamps card dimensions", () => {
    const list = "  ABBA — SOS \r\n\r\nQueen – Bohemian Rhapsody\tКино - Пачка сигарет;A-ha — Take On Me\r\n";
    expect(parseSongList(list)).toEqual([
      "ABBA — SOS",
      "",
      "Queen – Bohemian Rhapsody",
      "Кино - Пачка сигарет",
      "A-ha — Take On Me",
    ]);

    const tiny = normalizeImportedCard({ name: "Tiny", rows: 1, cols: -5, songs: ["A"] });
    expect(tiny.rows).toBe(2);
    expect(tiny.cols).toBe(2);
    expect(tiny.cells.length).toBe(4);

    const huge = normalizeImportedCard({ name: "Huge", rows: 50, cols: 99, songs: ["A", "B"] });
    expect(huge.rows).toBe(9);
    expect(huge.cols).toBe(9);
    expect(huge.cells.length).toBe(81);
  });
});
