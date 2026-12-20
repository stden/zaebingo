/**
 * Winning pattern evaluator for flexible rows × cols music bingo grids.
 */

export const PATTERNS = [
  { id: "line", label: "1 линия (гор/верт/диаг)" },
  { id: "row", label: "Горизонталь" },
  { id: "col", label: "Вертикаль" },
  { id: "diagonal", label: "Диагональ" },
  { id: "two_lines", label: "2 линии" },
  { id: "corners", label: "4 угла" },
  { id: "cross", label: "Крест (X)" },
  { id: "frame", label: "Рамка" },
  { id: "full", label: "Вся карточка" },
  { id: "custom", label: "Своя фигура" },
];

export function getPatternLabel(id) {
  const found = PATTERNS.find((p) => p.id === id);
  return found ? found.label : "1 линия";
}

function getAllLines(rows, cols) {
  const lines = [];
  // Horizontal
  for (let r = 0; r < rows; r++) {
    const idxs = [];
    for (let c = 0; c < cols; c++) idxs.push(r * cols + c);
    lines.push({ name: `Строка ${r + 1}`, indices: idxs, type: "row" });
  }
  // Vertical
  for (let c = 0; c < cols; c++) {
    const idxs = [];
    for (let r = 0; r < rows; r++) idxs.push(r * cols + c);
    lines.push({ name: `Столбец ${c + 1}`, indices: idxs, type: "col" });
  }
  // Diagonals (square grids)
  if (rows === cols) {
    lines.push({
      name: "Диагональ ↘",
      indices: Array.from({ length: rows }, (_, i) => i * cols + i),
      type: "diag",
    });
    lines.push({
      name: "Диагональ ↙",
      indices: Array.from({ length: rows }, (_, i) => i * cols + (cols - 1 - i)),
      type: "diag",
    });
  }
  return lines;
}

function getNamedSets(rows, cols, patternId, customPattern = []) {
  const lines = getAllLines(rows, cols);
  if (patternId === "row") return lines.filter((l) => l.type === "row");
  if (patternId === "col") return lines.filter((l) => l.type === "col");
  if (patternId === "diagonal") return lines.filter((l) => l.type === "diag");
  if (patternId === "line" || patternId === "two_lines") return lines;

  if (patternId === "custom") {
    const clean = Array.from(
      new Set(
        (Array.isArray(customPattern) ? customPattern : []).filter(
          (n) => Number.isInteger(n) && n >= 0 && n < rows * cols
        )
      )
    );
    return clean.length ? [{ name: "Своя фигура", indices: clean }] : [];
  }

  if (patternId === "corners") {
    return [
      {
        name: "4 угла",
        indices: [0, cols - 1, (rows - 1) * cols, rows * cols - 1],
      },
    ];
  }

  if (patternId === "cross") {
    const set = new Set();
    if (rows === cols) {
      for (let i = 0; i < rows; i++) {
        set.add(i * cols + i);
        set.add(i * cols + (cols - 1 - i));
      }
    } else {
      const mr = Math.floor(rows / 2);
      const mc = Math.floor(cols / 2);
      for (let c = 0; c < cols; c++) set.add(mr * cols + c);
      for (let r = 0; r < rows; r++) set.add(r * cols + mc);
    }
    return [{ name: "Крест", indices: Array.from(set) }];
  }

  if (patternId === "frame") {
    const set = new Set();
    for (let c = 0; c < cols; c++) {
      set.add(c);
      set.add((rows - 1) * cols + c);
    }
    for (let r = 0; r < rows; r++) {
      set.add(r * cols);
      set.add(r * cols + (cols - 1));
    }
    return [{ name: "Рамка", indices: Array.from(set) }];
  }

  // full card
  return [
    {
      name: "Вся карточка",
      indices: Array.from({ length: rows * cols }, (_, i) => i),
    },
  ];
}

export function evaluateCard(card, patternId = "line") {
  const rows = card.rows || 5;
  const cols = card.cols || 5;
  const cells = card.cells || [];
  const isMarked = (idx) => {
    const cell = cells[idx];
    return Boolean(cell && (cell.marked || cell.is_free));
  };

  const markedCount = cells.filter((c) => c && (c.marked || c.is_free)).length;
  const totalCount = rows * cols;
  const sets = getNamedSets(rows, cols, patternId, card.customPattern);

  const completedSets = [];
  const hotCells = new Set();
  const winningCells = new Set();
  const evaluatedLines = [];
  let closestRemaining = Infinity;
  let closestName = "";

  for (const s of sets) {
    const missing = s.indices.filter((i) => !isMarked(i));
    evaluatedLines.push({ name: s.name, indices: s.indices, missing });
    if (missing.length === 0) {
      completedSets.push(s);
    } else {
      if (missing.length < closestRemaining) {
        closestRemaining = missing.length;
        closestName = s.name;
      }
      if (missing.length === 1 && patternId !== "two_lines") {
        hotCells.add(missing[0]);
      }
    }
  }
  evaluatedLines.sort((a, b) => a.missing.length - b.missing.length);

  let isBingo = false;
  let winningLabel = "";
  let winningKey = "";

  if (patternId === "two_lines") {
    if (completedSets.length >= 2) {
      isBingo = true;
      const firstTwo = completedSets.slice(0, 2);
      winningLabel = `2 линии (${firstTwo.map((s) => s.name).join(" + ")})`;
      winningKey = `${card.id}:two_lines:${firstTwo.map((s) => s.name).sort().join("|")}`;
      firstTwo.forEach((s) => s.indices.forEach((i) => winningCells.add(i)));
    } else if (completedSets.length === 1) {
      completedSets[0].indices.forEach((i) => winningCells.add(i));
      // Mark cells 1 away from completing a second line as hot
      for (const s of sets) {
        const missing = s.indices.filter((i) => !isMarked(i));
        if (missing.length === 1) hotCells.add(missing[0]);
      }
    }
  } else if (completedSets.length >= 1) {
    isBingo = true;
    const win = completedSets[0];
    winningLabel = win.name;
    winningKey = `${card.id}:${patternId}:${completedSets.map((s) => s.name).sort().join("|")}`;
    completedSets.forEach((s) => s.indices.forEach((i) => winningCells.add(i)));
  }

  return {
    markedCount,
    totalCount,
    isBingo,
    winningLabel,
    winningKey,
    winningCells,
    hotCells,
    closestRemaining: closestRemaining === Infinity ? 0 : closestRemaining,
    closestName,
    completedCount: completedSets.length,
    lines: evaluatedLines,
  };
}
