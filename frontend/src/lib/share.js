/**
 * Card list parser, mark-preserving editor, and gzip+base64url #cards= link codec.
 * Compatible with both UI cards (4×9 personal / 5×5 team) and MCP import_cards format.
 */

import { normalizePatternForCard } from "./bingo.js";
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

export function parseSongList(text) {
  const clean = String(text || "").replace(/\r\n?/g, "\n").trimEnd();
  if (!clean) return [];
  return clean.split(/[\n\t;]/).map((s) => s.trim());
}

export function cellTextKey(cell) {
  if (!cell) return "";
  if (cell.is_free) return "FREE";
  return (cell.raw || (cell.artist ? `${cell.artist} — ${cell.title}` : cell.title)).trim();
}

export function applySongListToCard(card, name, rows, cols, text) {
  const r = Math.max(2, Math.min(9, parseInt(rows, 10) || card.rows));
  const c = Math.max(2, Math.min(9, parseInt(cols, 10) || card.cols));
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
    const prev = card.cells[i];
    const sameText = prev && cellTextKey(prev) === (parsed.is_free ? "FREE" : rawLine);
    nextCells.push({
      artist: parsed.artist,
      title: parsed.title,
      raw: parsed.raw,
      is_free: parsed.is_free,
      marked: parsed.is_free || Boolean(sameText && prev.marked),
    });
  }

  const cleanName = String(name).trim().slice(0, 32) || card.name;
  return {
    ...card,
    name: cleanName,
    rows: r,
    cols: c,
    goal: normalizePatternForCard({ rows: r, cols: c }, card.goal),
    cells: nextCells,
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

export function exportDeckPayload(cards) {
  return cards.slice(0, 16).map((card) => ({
    name: card.name,
    rows: card.rows,
    cols: card.cols,
    songs: card.cells.map((c) => cellTextKey(c)),
    marks: card.cells.map((c) => Boolean(c && (c.marked || c.is_free))),
    goal: normalizePatternForCard(card, card.goal),
  }));
}

export async function encodeCardsToHash(cards) {
  if (!Array.isArray(cards) || cards.length === 0 || cards.length > 16) {
    throw new Error("Нет карточек для создания ссылки.");
  }
  const payload = JSON.stringify(exportDeckPayload(cards));
  const stream = new Response(payload).body.pipeThrough(new CompressionStream("gzip"));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  if (bytes.length > 48000) {
    throw new Error("Слишком большой размер карточек для ссылки.");
  }
  return `#cards=${bytesToBase64Url(bytes)}`;
}

export function normalizeImportedCard(raw) {
  if (!raw || typeof raw !== "object") return null;
  const rows = Math.max(2, Math.min(9, parseInt(raw.rows, 10) || 4));
  const cols = Math.max(2, Math.min(9, parseInt(raw.cols, 10) || 9));
  const size = rows * cols;
  const name = String(raw.name || "").trim().slice(0, 32) || "Карточка";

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

  return createCard(name, rows, cols, cells, raw.goal);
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
  const stream = new Response(bytes).body.pipeThrough(new DecompressionStream("gzip"));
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
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  const text = new TextDecoder().decode(merged);
  const arr = JSON.parse(text);
  if (!Array.isArray(arr) || arr.length === 0 || arr.length > 16) {
    throw new Error("Неверный формат карточек.");
  }
  const cards = arr.map(normalizeImportedCard).filter(Boolean);
  if (cards.length === 0) {
    throw new Error("Не удалось прочитать карточки из ссылки.");
  }
  return {
    cards,
    goal: cards[0].goal,
  };
}
