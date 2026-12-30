/**
 * Official simultaneous «Музыкальное ЗаеБинго» rules evaluator
 * for personal (4×9, 10 prizes) and team (5×5, 3 prizes) sheets.
 */

export const PRIZE_COUNT = 13;
export const CENTER_4X9_INDICES = [12, 13, 14, 21, 22, 23];
export const CROSS_5X5_INDICES = [0, 4, 6, 8, 12, 16, 18, 20, 24];

export const PERSONAL_RULES = [
  {
    id: "column",
    key: "personal_column",
    label: "Столбец",
    shortLabel: "Столбец",
    desc: "Любой полный столбец A–I (4 песни)",
    call: "Да, детка!",
    sheet: "personal",
    slotStart: 0,
    slotCount: 4,
  },
  {
    id: "center",
    key: "personal_center",
    label: "Центр D2–F3",
    shortLabel: "Центр",
    desc: "6 серых клеток в центре (D2–F3)",
    call: "В яблочко!",
    sheet: "personal",
    slotStart: 4,
    slotCount: 3,
  },
  {
    id: "row",
    key: "personal_row",
    label: "Ряд",
    shortLabel: "Ряд",
    desc: "Любая полная строка 1–4 (9 песен)",
    call: "Бинго!",
    sheet: "personal",
    slotStart: 7,
    slotCount: 2,
  },
  {
    id: "full",
    key: "personal_full",
    label: "Всё поле",
    shortLabel: "Всё поле",
    desc: "Закрыты все 36 песен бланка",
    call: "Заебинго!",
    sheet: "personal",
    slotStart: 9,
    slotCount: 1,
  },
];

export const TEAM_RULES = [
  {
    id: "cross",
    key: "team_cross",
    label: "Обе диагонали (X)",
    shortLabel: "Диагонали X",
    desc: "Обе серые диагонали 5×5 (9 песен)",
    call: "Аллилуйя!",
    sheet: "team",
    slotStart: 10,
    slotCount: 2,
  },
  {
    id: "full",
    key: "team_full",
    label: "Всё поле",
    shortLabel: "Всё поле",
    desc: "Закрыты все 25 песен команды",
    call: "Мы вынесли всех!",
    sheet: "team",
    slotStart: 12,
    slotCount: 1,
  },
];

export const ALL_PRIZE_RULES = [...PERSONAL_RULES, ...TEAM_RULES];

export function isTeamCard(card) {
  return Boolean(card && card.rows === 5 && card.cols === 5);
}

export function normalizePrizeMarks(marks) {
  return Array.from({ length: PRIZE_COUNT }, (_, i) => Boolean(Array.isArray(marks) && marks[i]));
}

export function getPrizeLedger(prizeMarks) {
  const marks = normalizePrizeMarks(prizeMarks);
  const rules = ALL_PRIZE_RULES.map((rule) => {
    const slots = marks.slice(rule.slotStart, rule.slotStart + rule.slotCount);
    const claimed = slots.filter(Boolean).length;
    let nextSlotIndex = -1;
    for (let i = 0; i < slots.length; i++) {
      if (!slots[i]) {
        nextSlotIndex = rule.slotStart + i;
        break;
      }
    }
    return {
      ...rule,
      slots,
      claimed,
      remaining: rule.slotCount - claimed,
      exhausted: claimed === rule.slotCount,
      nextSlotIndex,
    };
  });
  const totalClaimed = marks.filter(Boolean).length;
  return {
    marks,
    totalCount: PRIZE_COUNT,
    totalClaimed,
    totalRemaining: PRIZE_COUNT - totalClaimed,
    rules,
  };
}

export function cellHasSong(cell) {
  return Boolean(cell && (String(cell.title || "").trim() || String(cell.artist || "").trim()));
}

export function isCellClosed(cell) {
  return cellHasSong(cell) && Boolean(cell.marked);
}

function getRuleLines(rows, cols, ruleId) {
  const letters = "ABCDEFGHI";
  if (ruleId === "column") {
    return Array.from({ length: cols }, (_, c) => ({
      name: `Столбец ${letters[c]}`,
      indices: Array.from({ length: rows }, (_, r) => r * cols + c),
    }));
  }
  if (ruleId === "center") {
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
  if (ruleId === "row") {
    return Array.from({ length: rows }, (_, r) => ({
      name: `Ряд ${r + 1}`,
      indices: Array.from({ length: cols }, (_, c) => r * cols + c),
    }));
  }
  if (ruleId === "cross") {
    const indices = [];
    for (let i = 0; i < rows * cols; i++) {
      const r = Math.floor(i / cols);
      const c = i % cols;
      if (r === c || r + c === cols - 1) indices.push(i);
    }
    return [{ name: "Обе диагонали (X)", indices }];
  }
  return [
    {
      name: "Всё поле",
      indices: Array.from({ length: rows * cols }, (_, i) => i),
    },
  ];
}

export function evaluateCard(card, prizeMarks = null) {
  const { rows, cols, cells } = card;
  const totalCount = rows * cols;
  const closedMask = cells.map((c) => isCellClosed(c));
  const songMask = cells.map((c) => cellHasSong(c));
  const markedCount = closedMask.filter(Boolean).length;
  const filledCount = songMask.filter(Boolean).length;

  const ledger = getPrizeLedger(prizeMarks);
  const sheetType = isTeamCard(card) ? "team" : "personal";
  const ruleStates = ledger.rules.filter((r) => r.sheet === sheetType);

  const completedWins = [];
  const hotCells = new Set();
  const hotTargets = [];
  const hotSeen = Object.create(null);
  const winningCells = new Set();
  const byRule = [];
  const allLines = [];

  let nextTarget = null;
  let oneAwayCount = 0;
  let twoAwayCount = 0;

  for (const rule of ruleStates) {
    const lines = getRuleLines(rows, cols, rule.id);
    if (lines.length === 0) continue;

    let completedCount = 0;
    let bestRuleLine = null;
    const ruleLinesEval = [];

    for (const line of lines) {
      const missing = line.indices.filter((i) => !closedMask[i]);
      const missingBlankCount = missing.filter((i) => !songMask[i]).length;
      const evalEntry = {
        ruleId: rule.id,
        ruleKey: rule.key,
        ruleLabel: rule.label,
        call: rule.call,
        exhausted: rule.exhausted,
        remainingPrizes: rule.remaining,
        slotCount: rule.slotCount,
        name: line.name,
        indices: line.indices,
        missing,
        missingBlankCount,
      };
      ruleLinesEval.push(evalEntry);
      allLines.push(evalEntry);

      if (missing.length === 0) {
        completedCount++;
        if (!rule.exhausted) {
          line.indices.forEach((i) => winningCells.add(i));
          completedWins.push({
            winKey: `${card.id}:${rule.key}:${line.name}`,
            ruleId: rule.id,
            ruleKey: rule.key,
            ruleLabel: rule.label,
            call: rule.call,
            lineName: line.name,
            remaining: rule.remaining,
            nextSlotIndex: rule.nextSlotIndex,
            cells: line.indices,
          });
        }
      } else if (!rule.exhausted) {
        if (missing.length === 1) {
          oneAwayCount++;
          const targetIdx = missing[0];
          if (songMask[targetIdx]) {
            hotCells.add(targetIdx);
            if (!hotSeen[targetIdx]) {
              hotSeen[targetIdx] = true;
              hotTargets.push({
                idx: targetIdx,
                ruleLabel: rule.label,
                lineName: line.name,
                call: rule.call,
              });
            }
          }
        } else if (missing.length === 2) {
          twoAwayCount++;
        }

        if (
          !nextTarget ||
          missing.length < nextTarget.missing.length ||
          (missing.length === nextTarget.missing.length &&
            missingBlankCount < nextTarget.missingBlankCount)
        ) {
          nextTarget = evalEntry;
        }
      }

      if (
        !bestRuleLine ||
        missing.length < bestRuleLine.missing.length ||
        (missing.length === bestRuleLine.missing.length &&
          missingBlankCount < bestRuleLine.missingBlankCount)
      ) {
        bestRuleLine = evalEntry;
      }
    }

    const doneInBest = bestRuleLine.indices.length - bestRuleLine.missing.length;
    byRule.push({
      ...rule,
      completedCount,
      bestLine: bestRuleLine,
      progressDone: doneInBest,
      progressTotal: bestRuleLine.indices.length,
    });
  }

  allLines.sort(
    (a, b) =>
      Number(a.exhausted) - Number(b.exhausted) ||
      a.missing.length - b.missing.length ||
      a.missingBlankCount - b.missingBlankCount
  );

  const allExhausted = byRule.every((r) => r.exhausted);
  const winningKey = completedWins
    .map((w) => w.winKey)
    .sort()
    .join("|");

  return {
    markedCount,
    filledCount,
    totalCount,
    isBingo: completedWins.length > 0,
    completedWins,
    primaryWin: completedWins[0] || null,
    winningKey,
    winningCells,
    hotCells,
    hotTargets,
    oneAwayCount,
    twoAwayCount,
    nextTarget,
    allExhausted,
    byRule,
    lines: allLines,
  };
}
