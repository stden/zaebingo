import test from "node:test";
import assert from "node:assert/strict";
import { PATTERNS, evaluateCard, getPatternLabel } from "../static/js/bingo.js";

function makeCard(rows, cols, markedIndices = [], freeIndices = []) {
  const cells = [];
  for (let i = 0; i < rows * cols; i++) {
    cells.push({
      title: `Song ${i}`,
      artist: "Artist",
      marked: markedIndices.includes(i),
      is_free: freeIndices.includes(i),
    });
  }
  return { id: "card1", name: "Test", rows, cols, cells };
}

test("PATTERNS and getPatternLabel cover all modes", () => {
  assert.equal(PATTERNS.length, 10);
  assert.equal(getPatternLabel("corners"), "4 угла");
  assert.equal(getPatternLabel("diagonal"), "Диагональ");
  assert.equal(getPatternLabel("custom"), "Своя фигура");
  assert.equal(getPatternLabel("unknown"), "1 линия");
});

test("line / row / col / diag and hot cell detection on 5x5", () => {
  // 4 of 5 in row 0 -> hot cell at index 4
  const almost = evaluateCard(makeCard(5, 5, [0, 1, 2, 3]), "line");
  assert.equal(almost.isBingo, false);
  assert.equal(almost.closestRemaining, 1);
  assert.ok(almost.hotCells.has(4));

  // Complete row 0
  const rowWin = evaluateCard(makeCard(5, 5, [0, 1, 2, 3, 4]), "row");
  assert.equal(rowWin.isBingo, true);
  assert.equal(rowWin.winningLabel, "Строка 1");

  // Complete col 2 with FREE center (12)
  const colWin = evaluateCard(makeCard(5, 5, [2, 7, 17, 22], [12]), "col");
  assert.equal(colWin.isBingo, true);
  assert.equal(colWin.winningLabel, "Столбец 3");

  // Complete main diagonal
  const diagWin = evaluateCard(makeCard(5, 5, [0, 6, 18, 24], [12]), "line");
  assert.equal(diagWin.isBingo, true);
  assert.equal(diagWin.winningLabel, "Диагональ ↘");
});

test("two_lines, corners, cross, frame, full patterns", () => {
  const oneLine = evaluateCard(makeCard(4, 4, [0, 1, 2, 3, 4, 5, 6]), "two_lines");
  assert.equal(oneLine.isBingo, false);
  assert.equal(oneLine.completedCount, 1);
  assert.ok(oneLine.hotCells.has(7));

  const twoLines = evaluateCard(makeCard(4, 4, [0, 1, 2, 3, 4, 5, 6, 7]), "two_lines");
  assert.equal(twoLines.isBingo, true);

  const corners = evaluateCard(makeCard(4, 4, [0, 3, 12, 15]), "corners");
  assert.equal(corners.isBingo, true);

  const cross4 = evaluateCard(makeCard(4, 4, [0, 5, 10, 15, 3, 6, 9, 12]), "cross");
  assert.equal(cross4.isBingo, true);

  // Rectangular 3x5 cross uses middle row & col
  const crossRect = evaluateCard(makeCard(3, 5, [5, 6, 7, 8, 9, 2, 12]), "cross");
  assert.equal(crossRect.isBingo, true);

  const frame3 = evaluateCard(makeCard(3, 3, [0, 1, 2, 3, 5, 6, 7, 8]), "frame");
  assert.equal(frame3.isBingo, true);

  const full2 = evaluateCard(makeCard(2, 2, [0, 1, 2, 3]), "full");
  assert.equal(full2.isBingo, true);
  assert.ok(Array.isArray(full2.lines));

  // Diagonal mode: square wins, non-square has 0 diagonals -> closestRemaining 0
  const diagModeWin = evaluateCard(makeCard(3, 3, [2, 4, 6]), "diagonal");
  assert.equal(diagModeWin.isBingo, true);
  assert.equal(diagModeWin.winningLabel, "Диагональ ↙");
  const diagRect = evaluateCard(makeCard(3, 5, [0, 6]), "diagonal");
  assert.equal(diagRect.isBingo, false);
  assert.equal(diagRect.closestRemaining, 0);

  // Custom pattern: empty, partial hot cell, deduplicated/out-of-bounds indices, and win
  const customEmpty = evaluateCard({ ...makeCard(3, 3, []), customPattern: null }, "custom");
  assert.equal(customEmpty.isBingo, false);
  assert.equal(customEmpty.lines.length, 0);

  const customHot = evaluateCard({ ...makeCard(3, 3, [0, 4]), customPattern: [0, 4, 8, 8, 99, -1] }, "custom");
  assert.equal(customHot.isBingo, false);
  assert.equal(customHot.closestRemaining, 1);
  assert.ok(customHot.hotCells.has(8));

  const customWin = evaluateCard({ ...makeCard(3, 3, [0, 4, 8]), customPattern: [0, 4, 8] }, "custom");
  assert.equal(customWin.isBingo, true);
  assert.equal(customWin.winningLabel, "Своя фигура");
});
