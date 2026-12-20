/**
 * Official ЗаеБинго winning combinations for personal (4×9) and team (5×5) cards.
 */

export const CENTER_4X9_INDICES = [12, 13, 14, 21, 22, 23];
export const CROSS_5X5_INDICES = [0, 4, 6, 8, 12, 16, 18, 20, 24];

export const PATTERNS = [
  {
    id: "column",
    label: "Столбец",
    call: "Да, детка!",
    slots: 4,
    forPersonal: true,
    forTeam: false,
    desc: "Любой полный вертикальный столбец карточки",
  },
  {
    id: "center",
    label: "Центр D2–F3",
    call: "В яблочко!",
    slots: 3,
    forPersonal: true,
    forTeam: false,
    desc: "6 центральных клеток бланка 4×9 (D2–F2 и D3–F3)",
  },
  {
    id: "row",
    label: "Ряд",
    call: "Бинго!",
    slots: 2,
    forPersonal: true,
    forTeam: false,
    desc: "Любая полная горизонтальная строка карточки",
  },
  {
    id: "cross",
    label: "Обе диагонали (X)",
    call: "Аллилуйя!",
    slots: 2,
    forPersonal: false,
    forTeam: true,
    desc: "Обе диагонали командной карточки 5×5 одновременно",
  },
  {
    id: "full",
    label: "Всё поле",
    call: "Заебинго!",
    teamCall: "Мы вынесли всех!",
    slots: 1,
    forPersonal: true,
    forTeam: true,
    desc: "Закрыты абсолютно все клетки бланка",
  },
];

export function isTeamCard(card) {
  return Boolean(card && card.rows === 5 && card.cols === 5);
}

export function normalizePatternForCard(card, patternId) {
  const raw = patternId === "all" ? "full" : patternId;
  if (isTeamCard(card)) {
    return raw === "full" ? "full" : "cross";
  }
  return ["column", "center", "row", "full"].includes(raw) ? raw : "column";
}

export function getAllowedPatternsForCard(card) {
  const team = isTeamCard(card);
  return PATTERNS.filter((p) => (team ? p.forTeam : p.forPersonal));
}

export function getPatternLabel(id) {
  const norm = id === "all" ? "full" : id;
  const found = PATTERNS.find((p) => p.id === norm);
  return found ? found.label : "Столбец";
}

export function getCallPhrase(card, patternId) {
  const norm = normalizePatternForCard(card, patternId);
  const found = PATTERNS.find((p) => p.id === norm);
  if (norm === "full" && isTeamCard(card)) {
    return found.teamCall;
  }
  return found.call;
}

function getNamedSets(rows, cols, patternId) {
  if (patternId === "row") {
    return Array.from({ length: rows }, (_, r) => ({
      name: `Ряд ${r + 1}`,
      indices: Array.from({ length: cols }, (_, c) => r * cols + c),
    }));
  }
  if (patternId === "center") {
    if (rows >= 3 && cols >= 6) {
      return [
        {
          name: "Центр D2–F3",
          indices: [
            cols + 3,
            cols + 4,
            cols + 5,
            2 * cols + 3,
            2 * cols + 4,
            2 * cols + 5,
          ],
        },
      ];
    }
    return [];
  }
  if (patternId === "cross") {
    const indices = [];
    for (let i = 0; i < rows * cols; i++) {
      const r = Math.floor(i / cols);
      const c = i % cols;
      if (r === c || r + c === cols - 1) indices.push(i);
    }
    return [{ name: "Обе диагонали (Аллилуйя!)", indices }];
  }
  if (patternId === "full") {
    return [
      {
        name: "Всё поле",
        indices: Array.from({ length: rows * cols }, (_, i) => i),
      },
    ];
  }
  return Array.from({ length: cols }, (_, c) => ({
    name: `Столбец ${c + 1}`,
    indices: Array.from({ length: rows }, (_, r) => r * cols + c),
  }));
}

export function evaluateCard(card, patternId = "column") {
  const rows = card.rows;
  const cols = card.cols;
  const cells = card.cells;
  const normPattern = normalizePatternForCard(card, patternId);
  const isMarked = (idx) => {
    const cell = cells[idx];
    return Boolean(cell && (cell.marked || cell.is_free));
  };

  const markedCount = cells.filter((c) => Boolean(c && (c.marked || c.is_free))).length;
  const totalCount = rows * cols;
  const sets = getNamedSets(rows, cols, normPattern);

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
      if (missing.length === 1) {
        hotCells.add(missing[0]);
      }
    }
  }
  evaluatedLines.sort((a, b) => a.missing.length - b.missing.length);

  let isBingo = false;
  let winningLabel = "";
  let winningKey = "";

  if (completedSets.length >= 1) {
    isBingo = true;
    const call = getCallPhrase(card, normPattern);
    winningLabel = `${completedSets[0].name} · «${call}»`;
    winningKey = `${card.id}:${normPattern}:${completedSets.map((s) => s.name).sort().join("|")}`;
    completedSets.forEach((s) => s.indices.forEach((i) => winningCells.add(i)));
  }

  return {
    markedCount,
    totalCount,
    patternId: normPattern,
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
