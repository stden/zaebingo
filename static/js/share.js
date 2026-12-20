/**
 * Card list parser, mark-preserving editor, and gzip+base64url #cards= link codec.
 * Compatible with both UI cards and MCP import_cards format.
 */

import { createCard, createEmptyCell } from "./storage.js";

const FREE_RE = /^(?:free|свободно|бонус|star|пусто)$/i;

function splitArtistTitle(line) {
  const s = line.trim();
  if (!s) return { artist: "", title: "", raw: "", is_free: false };
  if (FREE_RE.test(s)) return { artist: "", title: "FREE", raw: "FREE", is_free: true };
  if (s.includes(" — ")) {
    const [artist, title] = s.split(" — ", 2).map((x) => x.trim());
    return { artist, title, raw: s, is_free: false };
  }
  if (s.includes(" - ")) {
    const [artist, title] = s.split(" - ", 2).map((x) => x.trim());
    return { artist, title, raw: s, is_free: false };
  }
  return { artist: "", title: s, raw: s, is_free: false };
}

/**
 * Parse multiline, tab-separated (spreadsheet paste), or semicolon-separated song lists.
 * Preserves blank entries when lines are separated by newlines inside a grid.
 */
export function parseSongList(text) {
  const clean = String(text || "").replace(/\r\n?/g, "\n").trimEnd();
  if (!clean) return [];
  return clean.split(/[\n\t;]/).map((s) => s.trim());
}

function cellTextKey(cell) {
  if (!cell) return "";
  if (cell.is_free) return "FREE";
  return (cell.raw || (cell.artist ? `${cell.artist} — ${cell.title}` : cell.title) || "").trim();
}

/**
 * Apply parsed song list to card, resizing if requested and preserving existing marks
 * for cells whose song text stays identical at the same index.
 */
export function applySongListToCard(card, name, rows, cols, text) {
  const r = Math.max(2, Math.min(8, parseInt(rows, 10) || card.rows || 5));
  const c = Math.max(2, Math.min(8, parseInt(cols, 10) || card.cols || 5));
  const list = parseSongList(text);
  const size = r * c;
  if (list.length > size) {
    throw new Error(`Песен больше, чем клеток (${list.length} > ${size}). Увеличьте размер поля.`);
  }

  const nextCells = [];
  for (let i = 0; i < size; i++) {
    const rawLine = list[i] || "";
    if (!rawLine) {
      nextCells.push(createEmptyCell(false));
      continue;
    }
    const parsed = splitArtistTitle(rawLine);
    const prev = card.cells?.[i];
    const sameText = prev && cellTextKey(prev) === (parsed.is_free ? "FREE" : rawLine);
    nextCells.push({
      artist: parsed.artist,
      title: parsed.title,
      raw: parsed.raw,
      is_free: parsed.is_free,
      marked: parsed.is_free || Boolean(sameText && prev.marked),
    });
  }

  const cleanName = String(name || card.name || "Карточка").trim().slice(0, 32) || "Карточка";
  return {
    ...card,
    name: cleanName,
    rows: r,
    cols: c,
    cells: nextCells,
    customPattern: card.rows === r && card.cols === c ? card.customPattern || [] : [],
  };
}

function bytesToBase64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function base64UrlToBytes(str) {
  const b64 = str.replaceAll("-", "+").replaceAll("_", "/");
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function exportDeckPayload(cards) {
  return cards.slice(0, 16).map((card) => ({
    name: card.name,
    rows: card.rows,
    cols: card.cols,
    songs: (card.cells || []).map((c) => cellTextKey(c)),
    marks: (card.cells || []).map((c) => Boolean(c && (c.marked || c.is_free))),
    pattern: Array.isArray(card.customPattern) ? card.customPattern : [],
  }));
}

export async function encodeCardsToHash(cards) {
  if (!Array.isArray(cards) || cards.length === 0 || cards.length > 16) {
    throw new Error("Нет карточек для создания ссылки.");
  }
  const payload = JSON.stringify(exportDeckPayload(cards));
  const stream = new Blob([payload]).stream().pipeThrough(new CompressionStream("gzip"));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  if (bytes.length > 48000) {
    throw new Error("Слишком большой размер карточек для ссылки.");
  }
  return `#cards=${bytesToBase64Url(bytes)}`;
}

function normalizeImportedCard(raw) {
  if (!raw || typeof raw !== "object") return null;
  const rows = Math.max(2, Math.min(8, parseInt(raw.rows, 10) || 5));
  const cols = Math.max(2, Math.min(8, parseInt(raw.cols, 10) || 5));
  const size = rows * cols;
  const name = String(raw.name || "Карточка").trim().slice(0, 32) || "Карточка";

  let cells = null;
  if (Array.isArray(raw.cells)) {
    cells = raw.cells.slice(0, size);
  } else if (Array.isArray(raw.songs)) {
    const marks = Array.isArray(raw.marks) ? raw.marks : [];
    cells = [];
    for (let i = 0; i < size; i++) {
      const s = String(raw.songs[i] || "").trim();
      const parsed = splitArtistTitle(s);
      cells.push({
        artist: parsed.artist,
        title: parsed.title,
        raw: parsed.raw,
        is_free: parsed.is_free,
        marked: parsed.is_free || Boolean(marks[i] && s),
      });
    }
  } else {
    return null;
  }

  const card = createCard(name, rows, cols, cells);
  const pat = Array.isArray(raw.customPattern)
    ? raw.customPattern
    : Array.isArray(raw.pattern)
    ? raw.pattern
    : [];
  card.customPattern = pat.filter((n) => Number.isInteger(n) && n >= 0 && n < size);
  return {
    card,
    goal: typeof raw.goal === "string" ? raw.goal : null,
  };
}

export async function decodeCardsFromHash(hash) {
  if (!hash || !hash.startsWith("#cards=")) {
    throw new Error("Некорректная ссылка карточек.");
  }
  const encoded = hash.slice(7);
  if (!encoded || encoded.length > 64000) {
    throw new Error("Некорректная ссылка карточек.");
  }
  const bytes = base64UrlToBytes(encoded);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > 1048576) {
      await reader.cancel();
      throw new Error("Слишком много данных в ссылке.");
    }
    chunks.push(value);
  }
  const text = await new Blob(chunks).text();
  const arr = JSON.parse(text);
  if (!Array.isArray(arr) || arr.length === 0 || arr.length > 16) {
    throw new Error("Неверный формат карточек.");
  }
  const items = arr.map(normalizeImportedCard).filter(Boolean);
  if (items.length === 0) {
    throw new Error("Не удалось прочитать карточки из ссылки.");
  }
  return {
    cards: items.map((x) => x.card),
    goal: items.find((x) => x.goal)?.goal || null,
  };
}
