/**
 * Client-side standard PDF 1.4 printable blank generator for ЗаеБинго.
 * Renders 4×9 personal sheets in A4 Landscape and 5×5 team sheets in A4 Portrait.
 */

import { CENTER_4X9_INDICES, CROSS_5X5_INDICES, isCellClosed, isTeamCard } from "./bingo.js";

const A4_SHORT_PT = 595.28;
const A4_LONG_PT = 841.89;
const PX_SHORT = 1191;
const PX_LONG = 1684;

function encodeAscii(str) {
  const bytes = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    bytes[i] = str.charCodeAt(i) & 0xff;
  }
  return bytes;
}

export function buildPdfFromJpegs(pages) {
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new Error("Нет страниц для экспорта в PDF.");
  }

  const encoderChunks = [];
  const offsets = [0];
  let byteLen = 0;

  const pushBytes = (bytes) => {
    encoderChunks.push(bytes);
    byteLen += bytes.length;
  };
  const pushText = (str) => pushBytes(encodeAscii(str));

  const pageObjIds = pages.map((_, idx) => 5 + idx * 3);

  pushBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  offsets.push(byteLen);
  pushText("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

  offsets.push(byteLen);
  const kids = pageObjIds.map((id) => `${id} 0 R`).join(" ");
  pushText(`2 0 obj\n<< /Type /Pages /Kids [ ${kids} ] /Count ${pages.length} >>\nendobj\n`);

  pages.forEach((p, idx) => {
    const imgId = 3 + idx * 3;
    const contentId = 4 + idx * 3;
    const pageId = 5 + idx * 3;
    const streamCmd = `q\n${p.pageWidthPt.toFixed(2)} 0 0 ${p.pageHeightPt.toFixed(2)} 0 0 cm\n/Im0 Do\nQ\n`;

    offsets.push(byteLen);
    pushText(
      `${imgId} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${p.imgWidth} /Height ${p.imgHeight} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpegBytes.length} >>\nstream\n`
    );
    pushBytes(p.jpegBytes);
    pushText("\nendstream\nendobj\n");

    offsets.push(byteLen);
    pushText(`${contentId} 0 obj\n<< /Length ${streamCmd.length} >>\nstream\n${streamCmd}endstream\nendobj\n`);

    offsets.push(byteLen);
    pushText(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${p.pageWidthPt.toFixed(2)} ${p.pageHeightPt.toFixed(2)}] /Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
    );
  });

  const xrefStart = byteLen;
  pushText(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (let i = 1; i < offsets.length; i++) {
    pushText(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
  }
  pushText(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);

  const out = new Uint8Array(byteLen);
  let pos = 0;
  for (const chunk of encoderChunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}

export function wrapCanvasText(ctx, text, maxWidth, maxLines = 3) {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines = [];
  let current = words[0];
  for (let i = 1; i < words.length; i++) {
    const next = `${current} ${words[i]}`;
    if (ctx.measureText(next).width <= maxWidth) {
      current = next;
    } else {
      lines.push(current);
      current = words[i];
      if (lines.length === maxLines - 1) {
        const rest = [current, ...words.slice(i + 1)].join(" ");
        let trimmed = rest;
        while (trimmed.length > 1 && ctx.measureText(`${trimmed}…`).width > maxWidth) {
          trimmed = trimmed.slice(0, -1);
        }
        lines.push(trimmed === rest ? rest : `${trimmed}…`);
        return lines;
      }
    }
  }
  lines.push(current);
  return lines;
}

export async function renderCardToJpeg(card, options = {}) {
  const includeMarks = Boolean(options.includeMarks);
  const brandName = String(options.brandName || "Z.HARA");
  const rows = card.rows;
  const cols = card.cols;
  const team = isTeamCard(card);
  const landscape = cols > rows;

  const imgWidth = landscape ? PX_LONG : PX_SHORT;
  const imgHeight = landscape ? PX_SHORT : PX_LONG;
  const pageWidthPt = landscape ? A4_LONG_PT : A4_SHORT_PT;
  const pageHeightPt = landscape ? A4_SHORT_PT : A4_LONG_PT;

  const canvas = document.createElement("canvas");
  canvas.width = imgWidth;
  canvas.height = imgHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Canvas 2D недоступен для генерации PDF.");
  }

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, imgWidth, imgHeight);

  const marginX = 72;
  const headerTop = 44;
  const gridTop = 148;
  const gridBottom = landscape ? imgHeight - 196 : imgHeight - 218;
  const gridLeft = marginX + 34;
  const gridWidth = imgWidth - gridLeft - marginX;
  const gridHeight = gridBottom - gridTop;

  ctx.fillStyle = "#111827";
  ctx.font = "bold 40px system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillText(
    team ? `КОМАНДНОЕ ЗАЕБИНГО · ${card.name}` : `МУЗЫКАЛЬНОЕ ЗАЕБИНГО · ${card.name}`,
    marginX,
    headerTop
  );

  ctx.fillStyle = "#4b5563";
  ctx.font = "600 20px system-ui, sans-serif";
  const subtitle = team
    ? "Командный бланк 5×5 · @ZAEBINGO_TLN · Выигрыши действуют одновременно"
    : `Личный бланк ${rows}×${cols} · @ZAEBINGO_TLN · Все комбинации действуют одновременно`;
  ctx.fillText(subtitle, marginX, headerTop + 50);

  const cellW = gridWidth / cols;
  const cellH = gridHeight / rows;
  const letters = "ABCDEFGHI";

  ctx.fillStyle = "#374151";
  ctx.font = "bold 20px system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (let c = 0; c < cols; c++) {
    ctx.fillText(letters[c] || String(c + 1), gridLeft + c * cellW + cellW / 2, gridTop - 20);
  }
  for (let r = 0; r < rows; r++) {
    ctx.fillText(String(r + 1), gridLeft - 22, gridTop + r * cellH + cellH / 2);
  }

  const isPersonalCenter = rows === 4 && cols === 9;
  const centerSet = new Set(CENTER_4X9_INDICES);
  const crossSet = new Set(CROSS_5X5_INDICES);

  for (let i = 0; i < rows * cols; i++) {
    const r = Math.floor(i / cols);
    const c = i % cols;
    const x = gridLeft + c * cellW;
    const y = gridTop + r * cellH;
    const cell = card.cells[i];
    const marked = includeMarks && isCellClosed(cell);
    const shaded =
      (isPersonalCenter && centerSet.has(i)) ||
      (team && crossSet.has(i));

    ctx.fillStyle = marked ? "#fde68a" : shaded ? "#e5e7eb" : "#ffffff";
    ctx.fillRect(x, y, cellW, cellH);

    ctx.strokeStyle = "#111827";
    ctx.lineWidth = shaded ? 2.4 : 1.5;
    ctx.strokeRect(x, y, cellW, cellH);

    ctx.fillStyle = "#9ca3af";
    ctx.font = "600 12px system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(`${letters[c] || String(c + 1)}${r + 1}`, x + 6, y + 5);

    const text = cell && cell.title
      ? cell.artist
        ? `${cell.artist} — ${cell.title}`
        : cell.title
      : "";
    if (text) {
      ctx.fillStyle = "#111827";
      ctx.font = team ? "600 20px system-ui, sans-serif" : "600 15px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const lines = wrapCanvasText(ctx, text, cellW - 18, 3);
      const lineGap = team ? 25 : 19;
      const startY = y + cellH / 2 - ((lines.length - 1) * lineGap) / 2;
      lines.forEach((line, idx) => {
        ctx.fillText(line, x + cellW / 2, startY + idx * lineGap);
      });
    }

    if (marked) {
      ctx.fillStyle = "#15803d";
      ctx.font = "bold 20px system-ui, sans-serif";
      ctx.textAlign = "right";
      ctx.textBaseline = "top";
      ctx.fillText("✓", x + cellW - 8, y + 4);
    }
  }

  const rulesTop = gridBottom + 18;
  const rulesH = imgHeight - rulesTop - 52;
  ctx.fillStyle = "#f9fafb";
  ctx.fillRect(gridLeft, rulesTop, gridWidth, rulesH);
  ctx.strokeStyle = "#111827";
  ctx.lineWidth = 1.5;
  ctx.strokeRect(gridLeft, rulesTop, gridWidth, rulesH);

  ctx.fillStyle = "#111827";
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  if (team) {
    ctx.font = "bold 20px system-ui, sans-serif";
    ctx.fillText("ПРАВИЛА ИГРЫ (3 ПРИЗА)", gridLeft + 18, rulesTop + 14);
    ctx.font = "500 18px system-ui, sans-serif";
    ctx.fillText(
      "1. Зачеркните 2 диагонали (X) и крикните «АЛЛИЛУЙЯ!» — 2 приза.",
      gridLeft + 18,
      rulesTop + 48
    );
    ctx.fillText(
      "2. Зачеркните все 25 песен и крикните «МЫ ВЫНЕСЛИ ВСЕХ!» — 1 приз.",
      gridLeft + 18,
      rulesTop + 78
    );
    ctx.fillText("3. Пустая клетка не засчитывается!", gridLeft + 18, rulesTop + 108);
  } else {
    ctx.font = "bold 19px system-ui, sans-serif";
    ctx.fillText("ПРАВИЛА ИГРЫ · 10 ПРИЗОВ ЗА РАУНД", gridLeft + 18, rulesTop + 12);
    ctx.font = "500 16px system-ui, sans-serif";
    ctx.fillText(
      "1) Столбец A–I (4 песни) → «ДА, ДЕТКА!» [4 приза]   2) Серые D2–F3 (6) → «В ЯБЛОЧКО!» [3 приза]",
      gridLeft + 18,
      rulesTop + 42
    );
    ctx.fillText(
      "3) Ряд 1–4 (9 песен) → «БИНГО!» [2 приза]   4) Всё поле (36) → «ЗАЕБИНГО!» [1 приз]",
      gridLeft + 18,
      rulesTop + 68
    );
    ctx.fillText(
      "5) Приз забирает крикнувший первым. Пустая клетка не засчитывается!",
      gridLeft + 18,
      rulesTop + 94
    );
  }

  const hostLabel = options.hostLabel !== undefined ? options.hostLabel : window.location.host;
  const footer = hostLabel ? `${brandName} · ${hostLabel}` : brandName;
  ctx.fillStyle = "#6b7280";
  ctx.font = "500 18px system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "bottom";
  ctx.fillText(footer, marginX, imgHeight - 28);

  const jpegBlob = await new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) reject(new Error("Не удалось сформировать страницу PDF."));
        else resolve(blob);
      },
      "image/jpeg",
      0.92
    );
  });

  return {
    jpegBytes: new Uint8Array(await jpegBlob.arrayBuffer()),
    imgWidth,
    imgHeight,
    pageWidthPt,
    pageHeightPt,
  };
}

export async function downloadCardsPdf(cards, options = {}) {
  if (!Array.isArray(cards) || cards.length === 0) {
    throw new Error("Нет карточек для экспорта в PDF.");
  }
  const pages = [];
  for (const card of cards) {
    pages.push(await renderCardToJpeg(card, options));
  }
  const pdfBytes = buildPdfFromJpegs(pages);
  const blob = new Blob([pdfBytes], { type: "application/pdf" });
  const filename = options.filename || "zaebingo-blanks.pdf";
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  return pdfBytes;
}
