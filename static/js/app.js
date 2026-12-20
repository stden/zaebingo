/**
 * Музыкальное ЗаеБинго & Full Shazam Suite
 * Pure ES module, zero inline handlers (strict CSP compliant).
 */

import { AudioRecorderController, PreviewPlayer } from "./audio.js";
import { PATTERNS, evaluateCard, getPatternLabel } from "./bingo.js";
import { findActiveLyricIndex, parseSyncedLyrics } from "./lyrics.js";
import { cellCoord, findMatchesAcrossCards, searchCardsLocal } from "./matcher.js";
import { uploadCardPhoto } from "./scanner.js";
import { applySongListToCard, decodeCardsFromHash, encodeCardsToHash } from "./share.js";
import {
  buildDemoCells,
  createCard,
  createEmptyCell,
  getSavedPin,
  loadState,
  saveState,
  setSavedPin,
  upsertLibraryTrack,
} from "./storage.js";

// --- State ---
const state = loadState();
let serverConfig = { pin_required: true, ocr_available: true, shazam_available: true };
let undoStack = [];
let searchQuery = "";
let editMode = false;
let currentShazamTrack = null;
let currentShazamMatches = [];
let lastAutoTrackKey = "";
let autoShazamActive = false;
let autoCycleTimer = null;
let autoCountdownTimer = null;
let wakeLockSentinel = null;
let pendingPinAction = null;
let scanReviewData = null;
let editingCellCtx = null; // { cardId, cellIndex }
let shazamSearchMode = "all";
let currentChartsCountry = "ee";
let libraryFilter = "all";
let toastTimer = null;
let longPressTimer = null;
let longPressFired = false;

const recorder = new AudioRecorderController();
let player = null;

// --- Helpers ---
const $ = (id) => document.getElementById(id);

function vibrate(pattern) {
  try {
    if (navigator.vibrate) navigator.vibrate(pattern);
  } catch {
    // ignore
  }
}

function showToast(msg, ms = 2600) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), ms);
}

function getActiveCard() {
  return state.cards.find((c) => c.id === state.activeCardId) || state.cards[0];
}

function persist() {
  saveState(state);
}

function openModal(id) {
  $(id).classList.remove("hidden");
}

function closeModal(id) {
  $(id).classList.add("hidden");
}

function escapeAttrUrl(url) {
  if (!url) return "";
  try {
    const u = new URL(url, window.location.origin);
    if (u.protocol === "https:" || u.protocol === "http:" || u.protocol === "data:") {
      return u.href;
    }
  } catch {
    // ignore
  }
  return "";
}

function makeEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

function formatTime(ts) {
  if (!ts) return "";
  try {
    return new Date(ts).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

function trackKey(track) {
  return `${(track.artist || "").trim().toLowerCase()}::${(track.title || "").trim().toLowerCase()}`;
}

function isFavorite(track) {
  const k = trackKey(track);
  return state.library.some((item) => trackKey(item) === k && item.favorite);
}

function buildLinks(track) {
  if (track.links && typeof track.links === "object") return track.links;
  const q = encodeURIComponent(`${track.artist || ""} ${track.title || ""}`.trim());
  return {
    shazam: track.shazam_url || `https://www.shazam.com/search/${q}`,
    apple_music: track.apple_music_url || `https://music.apple.com/search?term=${q}`,
    spotify: `https://open.spotify.com/search/${q}`,
    youtube: `https://www.youtube.com/results?search_query=${q}`,
  };
}

// --- Wake Lock ---
async function setWakeLock(enable) {
  const btn = $("btn-wakelock");
  if (!enable) {
    if (wakeLockSentinel) {
      try {
        await wakeLockSentinel.release();
      } catch {
        // ignore
      }
      wakeLockSentinel = null;
    }
    btn.classList.remove("active");
    return;
  }
  if (!("wakeLock" in navigator)) {
    showToast("Браузер не поддерживает удержание экрана.");
    return;
  }
  try {
    wakeLockSentinel = await navigator.wakeLock.request("screen");
    btn.classList.add("active");
    wakeLockSentinel.addEventListener("release", () => {
      wakeLockSentinel = null;
      btn.classList.remove("active");
    });
  } catch {
    btn.classList.remove("active");
  }
}

// --- PIN / Authenticated API helper ---
function promptForPin(onSuccess) {
  pendingPinAction = onSuccess || null;
  $("pin-error").classList.add("hidden");
  $("pin-input").value = getSavedPin();
  openModal("modal-pin");
  setTimeout(() => $("pin-input").focus(), 100);
}

async function apiFetch(url, options = {}) {
  const pin = getSavedPin();
  const headers = new Headers(options.headers || {});
  if (pin) headers.set("X-Access-Pin", pin);
  const resp = await fetch(url, { ...options, headers });
  if (resp.status === 401) {
    const err = new Error("Требуется верный PIN-код доступа.");
    err.status = 401;
    throw err;
  }
  if (!resp.ok) {
    let detail = `Ошибка сервера (${resp.status})`;
    try {
      const data = await resp.json();
      if (data && data.detail) detail = data.detail;
    } catch {
      // ignore
    }
    const err = new Error(detail);
    err.status = resp.status;
    throw err;
  }
  return resp.json();
}

function ensurePinThen(action) {
  if (serverConfig.pin_required && !getSavedPin()) {
    promptForPin(action);
    return;
  }
  action();
}

// --- Rendering ---
function renderAll() {
  renderHeaderBadges();
  renderTabs();
  renderGrid();
  renderShazamBanner();
}

function renderHeaderBadges() {
  $("library-badge").textContent = String(state.library.length);
  $("goal-label").textContent = getPatternLabel(state.pattern);
  $("btn-undo").disabled = undoStack.length === 0;
  $("btn-toggle-edit-mode").textContent = editMode ? "✓ Готово" : "✏ Режим правки";
  $("btn-open-pin").classList.toggle("active", Boolean(getSavedPin()));
}

function renderTabs() {
  const container = $("card-tabs");
  container.innerHTML = "";
  const localMatches = searchQuery ? searchCardsLocal(state.cards, searchQuery) : [];
  const otherTabsHits = new Map();

  for (const card of state.cards) {
    const btn = makeEl("button", "card-tab");
    btn.type = "button";
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(card.id === state.activeCardId));
    if (card.id === state.activeCardId) btn.classList.add("active");
    btn.append(document.createTextNode(card.name));

    const hitCount =
      localMatches.filter((m) => m.cardId === card.id).length +
      (currentShazamMatches.length
        ? currentShazamMatches.filter((m) => m.cardId === card.id).length
        : 0);
    if (hitCount > 0) {
      btn.append(makeEl("span", "tab-badge", String(hitCount)));
      if (card.id !== state.activeCardId) {
        otherTabsHits.set(card.name, hitCount);
      }
    }

    btn.addEventListener("click", () => {
      state.activeCardId = card.id;
      persist();
      renderAll();
    });
    container.append(btn);
  }

  const otherRow = $("search-other-tabs");
  otherRow.innerHTML = "";
  const unmarkedLocal = searchQuery
    ? localMatches.filter((m) => {
        const card = state.cards.find((c) => c.id === m.cardId);
        const cell = card?.cells[m.cellIndex];
        return cell && !cell.is_free && !cell.marked;
      })
    : [];
  if (searchQuery && (otherTabsHits.size > 0 || unmarkedLocal.length >= 2)) {
    if (otherTabsHits.size > 0) {
      const parts = Array.from(otherTabsHits.entries()).map(([name, cnt]) => `${name}: ${cnt}`);
      otherRow.append(makeEl("span", "", `Также найдено на других карточках — ${parts.join(", ")}`));
    }
    if (unmarkedLocal.length >= 2) {
      const bBtn = makeEl("button", "match-chip batch-mark-btn", batchMarkLabel(unmarkedLocal));
      bBtn.type = "button";
      bBtn.addEventListener("click", () => applyBatchMark(unmarkedLocal));
      otherRow.append(bBtn);
    }
    otherRow.classList.remove("hidden");
  } else {
    otherRow.classList.add("hidden");
  }
}

function renderGrid() {
  const card = getActiveCard();
  if (!card) return;
  const rows = card.rows || 5;
  const cols = card.cols || 5;
  const gridEl = $("bingo-grid");
  gridEl.style.setProperty("--cols", String(cols));
  gridEl.style.setProperty("--rows", String(rows));
  gridEl.innerHTML = "";

  const nonFreeFilled = card.cells.filter(
    (c) => c && !c.is_free && ((c.title || "").trim() || (c.artist || "").trim())
  ).length;
  $("empty-card-banner").classList.toggle("hidden", nonFreeFilled > 0);

  const evalRes = evaluateCard(card, state.pattern);
  const progressEl = $("btn-open-closest");
  if (evalRes.isBingo) {
    progressEl.textContent = `🎉 БИНГО! (${evalRes.winningLabel}) · ${evalRes.markedCount}/${evalRes.totalCount}`;
    progressEl.classList.add("hot");
  } else if (evalRes.closestRemaining === 1) {
    progressEl.textContent = `🔥 1 до ${evalRes.closestName}! · ${evalRes.markedCount}/${evalRes.totalCount}`;
    progressEl.classList.add("hot");
  } else {
    progressEl.textContent = `Отмечено ${evalRes.markedCount}/${evalRes.totalCount}`;
    progressEl.classList.remove("hot");
  }

  const localHits = searchQuery
    ? new Set(searchCardsLocal([card], searchQuery).map((m) => m.cellIndex))
    : new Set();
  const shazamHits = new Set(
    currentShazamMatches.filter((m) => m.cardId === card.id).map((m) => m.cellIndex)
  );

  card.cells.forEach((cell, idx) => {
    const r = Math.floor(idx / cols);
    const c = idx % cols;
    const btn = makeEl("button", "cell");
    btn.type = "button";
    const isEmpty = !cell.is_free && !cell.title && !cell.artist;
    if (isEmpty) btn.classList.add("empty");
    if (cell.is_free) btn.classList.add("free");
    if (cell.marked || cell.is_free) btn.classList.add("marked");
    if (evalRes.hotCells.has(idx) && !(cell.marked || cell.is_free)) btn.classList.add("hot");
    if (evalRes.winningCells.has(idx)) btn.classList.add("winning");
    if (localHits.has(idx)) btn.classList.add("search-match");
    if (shazamHits.has(idx)) btn.classList.add("shazam-match");
    if (searchQuery && localHits.size > 0 && !localHits.has(idx)) btn.classList.add("dimmed");
    if (editMode) btn.classList.add("edit-mode");

    btn.append(makeEl("span", "cell-coord", cellCoord(r, c)));
    const titleText = cell.is_free ? "FREE" : cell.title || cell.raw || "—";
    btn.append(makeEl("span", "cell-title", titleText));
    if (!cell.is_free && cell.artist) {
      btn.append(makeEl("span", "cell-artist", cell.artist));
    }

    // Long press -> edit cell modal; tap -> toggle mark (or edit in editMode)
    const cancelPress = () => {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    };
    btn.addEventListener("pointerdown", () => {
      longPressFired = false;
      clearTimeout(longPressTimer);
      longPressTimer = setTimeout(() => {
        longPressFired = true;
        vibrate(25);
        openCellEditor(card.id, idx);
      }, 520);
    });
    btn.addEventListener("pointerup", cancelPress);
    btn.addEventListener("pointerleave", cancelPress);
    btn.addEventListener("pointercancel", cancelPress);
    btn.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      openCellEditor(card.id, idx);
    });
    btn.addEventListener("click", () => {
      if (longPressFired) {
        longPressFired = false;
        return;
      }
      if (editMode || isEmpty) {
        openCellEditor(card.id, idx);
      } else {
        toggleCellMark(card.id, idx);
      }
    });

    gridEl.append(btn);
  });
}

function toggleCellMark(cardId, cellIndex, forceState = null) {
  const card = state.cards.find((c) => c.id === cardId);
  if (!card || !card.cells[cellIndex]) return;
  const cell = card.cells[cellIndex];
  if (cell.is_free) return;
  const prev = Boolean(cell.marked);
  const next = forceState === null ? !prev : Boolean(forceState);
  if (prev === next) return;

  undoStack.push({ cardId, cellIndex, prev });
  if (undoStack.length > 50) undoStack.shift();
  cell.marked = next;
  vibrate(next ? 20 : 10);
  persist();
  renderAll();

  if (next) checkAndCelebrate(card);
}

function checkAndCelebrate(card) {
  const res = evaluateCard(card, state.pattern);
  if (!res.isBingo) return;
  if (state.celebratedKeys.includes(res.winningKey)) return;

  state.celebratedKeys.push(res.winningKey);
  persist();
  vibrate([120, 60, 120, 60, 240]);

  $("bingo-meta").textContent = `${card.name} · ${res.winningLabel}`;
  const list = $("bingo-songs-list");
  list.innerHTML = "";
  const cols = card.cols || 5;
  Array.from(res.winningCells)
    .sort((a, b) => a - b)
    .forEach((idx) => {
      const c = card.cells[idx];
      if (!c) return;
      const coord = cellCoord(Math.floor(idx / cols), idx % cols);
      const label = c.is_free ? "FREE (бонус)" : c.artist ? `${c.artist} — ${c.title}` : c.title;
      list.append(makeEl("li", "", `[${coord}] ${label}`));
    });
  $("bingo-overlay").classList.remove("hidden");
}

function batchMarkLabel(unmarked) {
  const cardIds = new Set(unmarked.map((m) => m.cardId));
  return cardIds.size === 2 && unmarked.length === 2
    ? "✓ Отметить на обеих"
    : `✓ Отметить на всех (${unmarked.length})`;
}

function applyBatchMark(matches) {
  const seen = new Set();
  const batch = [];
  const touchedCards = new Map();
  for (const m of matches) {
    const key = `${m.cardId}:${m.cellIndex}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const card = state.cards.find((c) => c.id === m.cardId);
    const cell = card?.cells[m.cellIndex];
    if (!cell || cell.is_free || cell.marked) continue;
    batch.push({ cardId: m.cardId, cellIndex: m.cellIndex, prev: false });
    cell.marked = true;
    touchedCards.set(card.id, card);
  }
  if (!batch.length) return;
  undoStack.push(batch);
  if (undoStack.length > 50) undoStack.shift();
  vibrate(25);
  persist();
  renderAll();
  for (const card of touchedCards.values()) {
    checkAndCelebrate(card);
  }
  showToast(`Отмечено на карточках: ${batch.length}`);
}

function resetAllCardsMarks() {
  if (!confirm("Начать новый раунд и снять все отметки со всех карточек?")) return;
  undoStack = [];
  currentShazamMatches = [];
  state.celebratedKeys = [];
  state.cards.forEach((card) => {
    (card.cells || []).forEach((c) => {
      c.marked = Boolean(c.is_free);
    });
  });
  persist();
  renderAll();
  showToast("Новый раунд! Все отметки сняты.");
}

function openClosestModal() {
  const card = getActiveCard();
  if (!card) return;
  const cols = card.cols || 5;
  const evalRes = evaluateCard(card, state.pattern);
  const body = $("closest-body");
  body.innerHTML = "";
  if (!evalRes.lines || evalRes.lines.length === 0) {
    body.append(
      makeEl(
        "p",
        "muted",
        state.pattern === "custom"
          ? "Для «Своей фигуры» ещё не выбраны клетки (откройте 🎯 Цель)."
          : "Нет доступных комбинаций для текущей сетки."
      )
    );
    openModal("modal-closest");
    return;
  }
  evalRes.lines.slice(0, 10).forEach((line) => {
    const item = makeEl("div", "closest-item");
    const head = makeEl("div", "closest-head");
    head.append(
      makeEl("span", "", line.name),
      makeEl(
        "span",
        "",
        line.missing.length === 0 ? "✓ Готово" : `Осталось ${line.missing.length}`
      )
    );
    item.append(head);
    if (line.missing.length > 0) {
      const missingLabels = line.missing.map((idx) => {
        const c = card.cells[idx];
        const coord = cellCoord(Math.floor(idx / cols), idx % cols);
        const label = c?.title
          ? c.artist
            ? `${c.artist} — ${c.title}`
            : c.title
          : c?.raw || "Пустая ячейка";
        return `[${coord}] ${label}`;
      });
      item.append(makeEl("div", "closest-missing", `Не хватает: ${missingLabels.join(", ")}`));
    }
    body.append(item);
  });
  openModal("modal-closest");
}

function undoLastMark() {
  const last = undoStack.pop();
  if (!last) return;
  const entries = Array.isArray(last) ? last : [last];
  let undone = 0;
  for (const item of entries) {
    const card = state.cards.find((c) => c.id === item.cardId);
    if (card && card.cells[item.cellIndex]) {
      card.cells[item.cellIndex].marked = item.prev;
      undone++;
    }
  }
  if (undone > 0) {
    persist();
    renderAll();
    showToast(undone > 1 ? `Отменено отметок: ${undone}.` : "Отметка возвращена.");
  }
}

// --- Floating Shazam Result Banner ---
function renderShazamBanner() {
  const banner = $("shazam-banner");
  if (!currentShazamTrack) {
    banner.classList.add("hidden");
    return;
  }
  const t = currentShazamTrack;
  $("sb-cover").src = escapeAttrUrl(t.cover_url) || "/icon.svg";
  $("sb-title").textContent = t.title || "Без названия";
  $("sb-artist").textContent = t.artist || "";

  const summary = $("sb-match-summary");
  const matchesList = $("sb-matches-list");
  matchesList.innerHTML = "";

  if (currentShazamMatches.length > 0) {
    summary.textContent = `✓ Найдено совпадений на карточках: ${currentShazamMatches.length}`;
    summary.classList.remove("miss");
    const unmarked = currentShazamMatches.filter((m) => {
      const card = state.cards.find((c) => c.id === m.cardId);
      const cell = card?.cells[m.cellIndex];
      return cell && !cell.is_free && !cell.marked;
    });
    if (unmarked.length >= 2) {
      const batchBtn = makeEl("button", "match-chip batch-mark-btn", batchMarkLabel(unmarked));
      batchBtn.type = "button";
      batchBtn.addEventListener("click", () => {
        applyBatchMark(unmarked);
        renderShazamBanner();
      });
      matchesList.append(batchBtn);
    }
    currentShazamMatches.slice(0, 6).forEach((m) => {
      const card = state.cards.find((c) => c.id === m.cardId);
      const isMarked = Boolean(card && card.cells[m.cellIndex]?.marked);
      const chip = makeEl(
        "button",
        `match-chip${isMarked ? " marked" : ""}`,
        isMarked ? `✓ ${m.cardName} [${m.coord}]` : `Зачеркнуть: ${m.cardName} [${m.coord}]`
      );
      chip.type = "button";
      chip.addEventListener("click", () => {
        if (state.activeCardId !== m.cardId) {
          state.activeCardId = m.cardId;
        }
        toggleCellMark(m.cardId, m.cellIndex, true);
        renderShazamBanner();
      });
      matchesList.append(chip);
    });
  } else {
    summary.textContent = "На текущих карточках не найдено (сохранено в «Мои шазамы»)";
    summary.classList.add("miss");
  }

  const prevBtn = $("btn-sb-preview");
  prevBtn.disabled = !t.preview_url;
  const pState = player.getState();
  const isPlayingThis = t.preview_url && pState.url === t.preview_url && pState.playing;
  prevBtn.textContent = isPlayingThis ? "⏸ Пауза" : "▶ Превью";
  prevBtn.classList.toggle("active", Boolean(isPlayingThis));

  $("btn-sb-fav").textContent = isFavorite(t) ? "★" : "☆";
  banner.classList.remove("hidden");
}

function handleRecognizedTrack(track, { fromAuto = false } = {}) {
  const key = trackKey(track);
  if (fromAuto && key === lastAutoTrackKey) {
    return; // skip duplicate consecutive song during Auto-Shazam
  }
  lastAutoTrackKey = key;

  const matches = findMatchesAcrossCards(state.cards, track.title, track.artist, 0.62);
  upsertLibraryTrack(state, track, matches.length);
  currentShazamTrack = track;
  currentShazamMatches = matches;

  if (matches.length > 0) {
    vibrate([90, 40, 90]);
    if (state.autoMark) {
      let autoMarkedCount = 0;
      for (const m of matches) {
        if (m.score >= 0.80) {
          const card = state.cards.find((c) => c.id === m.cardId);
          if (card && !card.cells[m.cellIndex]?.marked) {
            toggleCellMark(m.cardId, m.cellIndex, true);
            autoMarkedCount++;
          }
        }
      }
      if (autoMarkedCount > 0) {
        showToast(`Авто-отмечено: ${track.title} (${autoMarkedCount})!`);
      }
    } else if (matches[0].cardId !== state.activeCardId) {
      showToast(`Есть совпадение на «${matches[0].cardName}» [${matches[0].coord}]!`);
    } else {
      showToast(`Найдено: ${track.title} [${matches[0].coord}]!`);
    }
  } else if (fromAuto) {
    showToast(`🎧 ${track.artist} — ${track.title}`);
  }

  persist();
  renderAll();
}

// --- One-Tap & Auto Shazam ---
function updateMeter(bars) {
  const els = $("meter-bars").querySelectorAll("span");
  bars.forEach((v, i) => {
    if (els[i]) els[i].style.height = `${Math.max(4, Math.round(v * 18))}px`;
  });
}

async function recognizeBlob(blob, filename, { fromAuto = false } = {}) {
  const fd = new FormData();
  fd.append("audio", blob, filename);
  const data = await apiFetch("/api/recognize", { method: "POST", body: fd });
  if (data.matched && data.track) {
    handleRecognizedTrack(data.track, { fromAuto });
    return true;
  }
  if (!fromAuto) showToast("Песня не распознана. Поднесите телефон ближе к колонке и попробуйте снова.");
  return false;
}

async function runSingleListen({ fromAuto = false } = {}) {
  const btn = $("btn-shazam-listen");
  const icon = $("shazam-icon");
  const label = $("shazam-label");
  const meter = $("meter-wrap");
  const countdown = $("meter-countdown");

  if (recorder.isRecording) {
    recorder.stopEarly();
    return;
  }

  btn.classList.add("recording");
  icon.textContent = "⏹";
  label.textContent = fromAuto ? "Авто-слушаю..." : "Слушаю (тап — стоп)";
  meter.classList.remove("hidden");
  if (fromAuto) $("auto-status-text").textContent = "Авто-Шазам: слушаю эфир...";

  try {
    const sample = await recorder.recordSample({
      durationMs: 6000,
      onLevel: updateMeter,
      onTick: (sec) => {
        countdown.textContent = `${sec}с`;
      },
    });
    meter.classList.add("hidden");
    btn.classList.remove("recording");
    if (!sample || !sample.blob || sample.blob.size < 512) {
      return;
    }
    if (sample.hadSignal === false) {
      if (!fromAuto) {
        showToast("Микрофон не уловил звук (тишина). Проверьте разрешение и громкость.", 3500);
      } else {
        $("auto-status-text").textContent = "Авто-Шазам: тишина в эфире...";
      }
      return;
    }
    btn.classList.add("busy");
    icon.textContent = "⏳";
    label.textContent = "Распознаю...";
    if (fromAuto) $("auto-status-text").textContent = "Авто-Шазам: распознаю трек...";
    await recognizeBlob(sample.blob, sample.filename, { fromAuto });
  } catch (err) {
    meter.classList.add("hidden");
    btn.classList.remove("recording");
    if (err.status === 401) {
      stopAutoShazam();
      promptForPin(() => runSingleListen({ fromAuto: false }));
    } else if (!fromAuto) {
      showToast(err.message || "Не удалось записать аудио.", 3600);
    } else {
      $("auto-status-text").textContent = `Авто-Шазам: ${err.message || "ошибка"}`;
    }
  } finally {
    btn.classList.remove("recording", "busy");
    meter.classList.add("hidden");
    icon.textContent = "🎙";
    label.textContent = "Слушать";
  }
}

function scheduleNextAutoCycle() {
  if (!autoShazamActive) return;
  const waitSec = Math.max(4, (state.autoIntervalSec || 12) - 6);
  let left = waitSec;
  $("auto-status-text").textContent = `Авто-Шазам: пауза ${left}с...`;
  clearInterval(autoCountdownTimer);
  autoCountdownTimer = setInterval(() => {
    left--;
    if (!autoShazamActive) {
      clearInterval(autoCountdownTimer);
      return;
    }
    if (left > 0) $("auto-status-text").textContent = `Авто-Шазам: пауза ${left}с...`;
  }, 1000);

  clearTimeout(autoCycleTimer);
  autoCycleTimer = setTimeout(async () => {
    clearInterval(autoCountdownTimer);
    if (!autoShazamActive) return;
    await runSingleListen({ fromAuto: true });
    scheduleNextAutoCycle();
  }, waitSec * 1000);
}

async function startAutoShazam() {
  if (autoShazamActive) return;
  autoShazamActive = true;
  $("btn-shazam-auto").classList.add("active");
  $("auto-banner").classList.remove("hidden");
  await setWakeLock(true);
  await runSingleListen({ fromAuto: true });
  scheduleNextAutoCycle();
}

function stopAutoShazam() {
  autoShazamActive = false;
  clearTimeout(autoCycleTimer);
  clearInterval(autoCountdownTimer);
  if (recorder.isRecording) recorder.cancel();
  $("btn-shazam-auto").classList.remove("active");
  $("auto-banner").classList.add("hidden");
}

// --- Track Details & Lyrics Drawer ---
async function openTrackDrawer(track, { scrollToLyrics = false } = {}) {
  const body = $("track-modal-body");
  $("track-modal-title").textContent = scrollToLyrics ? "🎤 Текст песни" : "🎵 О треке";
  body.innerHTML = "";

  const hero = makeEl("div", "track-hero");
  const cover = makeEl("img", "track-hero-cover");
  cover.src = escapeAttrUrl(track.cover_url) || "/icon.svg";
  cover.alt = "";
  const meta = makeEl("div", "track-hero-meta");
  meta.append(makeEl("h3", "", track.title || "Без названия"));
  if (track.artist) meta.append(makeEl("div", "artist", track.artist));
  const tags = [track.album, track.year, track.genre].filter(Boolean).join(" · ");
  if (tags) meta.append(makeEl("div", "tags", tags));
  hero.append(cover, meta);
  body.append(hero);

  // Actions: fav + card matches
  const matches = findMatchesAcrossCards(state.cards, track.title, track.artist, 0.62);
  const actions = makeEl("div", "links-row");
  const favBtn = makeEl("button", "mini-btn", isFavorite(track) ? "★ В избранном" : "☆ В избранное");
  favBtn.type = "button";
  favBtn.addEventListener("click", () => {
    const k = trackKey(track);
    let entry = state.library.find((it) => trackKey(it) === k);
    if (!entry) entry = upsertLibraryTrack(state, track, matches.length);
    entry.favorite = !entry.favorite;
    favBtn.textContent = entry.favorite ? "★ В избранном" : "☆ В избранное";
    persist();
    renderHeaderBadges();
    renderShazamBanner();
  });
  actions.append(favBtn);

  const unmarkedDrawer = matches.filter((m) => {
    const card = state.cards.find((c) => c.id === m.cardId);
    const cell = card?.cells[m.cellIndex];
    return cell && !cell.is_free && !cell.marked;
  });
  if (unmarkedDrawer.length >= 2) {
    const bBtn = makeEl("button", "match-chip batch-mark-btn", batchMarkLabel(unmarkedDrawer));
    bBtn.type = "button";
    bBtn.addEventListener("click", () => {
      applyBatchMark(unmarkedDrawer);
      bBtn.remove();
      actions.querySelectorAll(".match-chip").forEach((el) => {
        el.classList.add("marked");
        if (el.textContent.startsWith("Отметить ")) {
          el.textContent = el.textContent.replace("Отметить ", "✓ ");
        }
      });
    });
    actions.append(bBtn);
  }

  for (const m of matches.slice(0, 4)) {
    const card = state.cards.find((c) => c.id === m.cardId);
    const isMarked = Boolean(card && card.cells[m.cellIndex]?.marked);
    const mBtn = makeEl(
      "button",
      `match-chip${isMarked ? " marked" : ""}`,
      isMarked ? `✓ ${m.cardName} [${m.coord}]` : `Отметить ${m.cardName} [${m.coord}]`
    );
    mBtn.type = "button";
    mBtn.addEventListener("click", () => {
      toggleCellMark(m.cardId, m.cellIndex, true);
      mBtn.classList.add("marked");
      mBtn.textContent = `✓ ${m.cardName} [${m.coord}]`;
    });
    actions.append(mBtn);
  }
  body.append(actions);

  let syncPlayerUi = () => {};
  // 30s Audio Preview Player
  if (track.preview_url) {
    const wrap = makeEl("div", "preview-player");
    const pBtn = makeEl("button", "mini-btn cyan", "▶ Превью 30с");
    pBtn.type = "button";
    const barWrap = makeEl("div", "preview-progress");
    const barFill = makeEl("div", "preview-progress-bar");
    barWrap.append(barFill);
    wrap.append(pBtn, barWrap);
    body.append(wrap);

    syncPlayerUi = () => {
      const ps = player.getState();
      const active = ps.url === track.preview_url;
      pBtn.textContent = active && ps.playing ? "⏸ Пауза" : "▶ Превью 30с";
      barFill.style.width = active ? `${Math.round(ps.progress * 100)}%` : "0%";
    };
    syncPlayerUi();
    pBtn.addEventListener("click", () => player.toggle(track.preview_url));
  }

  // External Links
  const links = buildLinks(track);
  const linksRow = makeEl("div", "links-row");
  [
    ["Shazam", links.shazam],
    ["Apple Music", links.apple_music],
    ["Spotify", links.spotify],
    ["YouTube", links.youtube],
  ].forEach(([label, href]) => {
    const safe = escapeAttrUrl(href);
    if (!safe) return;
    const a = makeEl("a", "ext-link", `${label} ↗`);
    a.href = safe;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    linksRow.append(a);
  });
  body.append(linksRow);

  // Lyrics Section with LRC Karaoke toggle
  const lyrHead = makeEl("div", "lyrics-header-row");
  lyrHead.append(makeEl("div", "section-label", "Текст песни"));
  const karaokeBtn = makeEl("button", "mini-btn hidden", "🎤 Караоке");
  karaokeBtn.type = "button";
  lyrHead.append(karaokeBtn);
  body.append(lyrHead);

  const lyricsBox = makeEl("div", "lyrics-box", "");
  body.append(lyricsBox);

  let syncedLines = parseSyncedLyrics(track.synced_lyrics || "");
  let karaokeMode = syncedLines.length > 0;
  let lastActiveLyricIdx = -1;
  let lyricsFetchDone = Boolean(track.lyrics && track.lyrics.length > 0);

  const updateKaraokeHighlight = () => {
    if (!karaokeMode || !syncedLines.length) return;
    const ps = player.getState();
    const isPlayingThis = Boolean(track.preview_url && ps.url === track.preview_url && ps.playing);
    const activeIdx = isPlayingThis ? findActiveLyricIndex(syncedLines, ps.currentTime || 0) : -1;
    if (activeIdx === lastActiveLyricIdx) return;
    lastActiveLyricIdx = activeIdx;
    lyricsBox.querySelectorAll(".lyric-line").forEach((el, idx) => {
      const active = idx === activeIdx;
      el.classList.toggle("active", active);
      if (active) el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  };

  const renderLyrics = () => {
    syncedLines = parseSyncedLyrics(track.synced_lyrics || "");
    if (!syncedLines.length) karaokeMode = false;
    karaokeBtn.classList.toggle("hidden", syncedLines.length === 0);
    karaokeBtn.classList.toggle("active", karaokeMode);
    karaokeBtn.textContent = karaokeMode ? "🎤 Караоке: ВКЛ" : "🎤 Караоке";
    lyricsBox.innerHTML = "";
    lastActiveLyricIdx = -1;

    if (karaokeMode && syncedLines.length > 0) {
      syncedLines.forEach((ln) => {
        lyricsBox.append(makeEl("div", "lyric-line", ln.text));
      });
      updateKaraokeHighlight();
    } else if (track.lyrics && track.lyrics.length > 0) {
      lyricsBox.textContent = track.lyrics.join("\n");
    } else if (lyricsFetchDone) {
      lyricsBox.textContent = "Текст песни не найден в базе.";
    } else {
      lyricsBox.textContent = "Загружаю текст песни...";
    }
  };

  karaokeBtn.addEventListener("click", () => {
    karaokeMode = !karaokeMode;
    renderLyrics();
  });

  const unsub = player.onChange(() => {
    syncPlayerUi();
    updateKaraokeHighlight();
  });
  const iv = setInterval(() => {
    if ($("modal-track").classList.contains("hidden")) {
      unsub();
      clearInterval(iv);
    }
  }, 500);

  renderLyrics();
  openModal("modal-track");
  if (scrollToLyrics) lyricsBox.scrollIntoView({ behavior: "smooth", block: "nearest" });

  // Fetch richer metadata/lyrics (or synced LRC if missing)
  const needsPlain = !(track.lyrics && track.lyrics.length > 0);
  const needsSyncedOnly = !needsPlain && !track.synced_lyrics && track.preview_url && (track.title || track.artist);
  if (needsPlain || needsSyncedOnly) {
    try {
      if (needsPlain && track.track_id) {
        const full = await apiFetch(`/api/shazam/track/${encodeURIComponent(track.track_id)}`);
        if (full) {
          if (Array.isArray(full.lyrics) && full.lyrics.length) track.lyrics = full.lyrics;
          if (full.synced_lyrics) track.synced_lyrics = full.synced_lyrics;
        }
      }
      if (!(track.lyrics && track.lyrics.length > 0) || (!track.synced_lyrics && track.preview_url)) {
        const lyr = await apiFetch(
          `/api/shazam/lyrics?artist=${encodeURIComponent(track.artist || "")}&title=${encodeURIComponent(track.title || "")}`
        );
        if (lyr && lyr.found) {
          if (Array.isArray(lyr.plain_lyrics) && lyr.plain_lyrics.length && !(track.lyrics && track.lyrics.length > 0)) {
            track.lyrics = lyr.plain_lyrics;
          }
          if (lyr.synced_lyrics && !track.synced_lyrics) {
            track.synced_lyrics = lyr.synced_lyrics;
            karaokeMode = true;
          }
        }
      }
      lyricsFetchDone = true;
      upsertLibraryTrack(state, track, matches.length);
      persist();
      renderLyrics();
    } catch (err) {
      if (needsPlain) {
        lyricsFetchDone = true;
        if (err.status === 401) {
          closeModal("modal-track");
          promptForPin(() => openTrackDrawer(track, { scrollToLyrics }));
        } else {
          lyricsBox.textContent = err.message || "Не удалось загрузить текст.";
        }
      }
    }
  }
}

// --- Shazam Search Modal ---
function renderTrackList(container, items, { emptyText = "Ничего не найдено." } = {}) {
  container.innerHTML = "";
  if (!items || items.length === 0) {
    container.append(makeEl("p", "muted", emptyText));
    return;
  }
  const pState = player.getState();

  items.forEach((track) => {
    const matches = findMatchesAcrossCards(state.cards, track.title, track.artist, 0.62);
    const row = makeEl("div", `track-item${matches.length ? " on-card" : ""}`);
    const img = makeEl("img", "track-cover");
    img.src = escapeAttrUrl(track.cover_url) || "/icon.svg";
    img.alt = "";

    const info = makeEl("div", "track-info");
    info.append(makeEl("div", "track-title", track.title || "Без названия"));
    const subParts = [track.artist, track.year].filter(Boolean);
    if (track.timestamp) subParts.push(formatTime(track.timestamp));
    info.append(makeEl("div", "track-sub", subParts.join(" · ")));
    if (track.lyric_snippet) {
      info.append(makeEl("div", "track-snippet", `«${track.lyric_snippet}»`));
    }
    if (matches.length > 0) {
      const mText = matches
        .slice(0, 2)
        .map((m) => `${m.cardName} [${m.coord}]`)
        .join(", ");
      info.append(makeEl("div", "sb-match-summary", `✓ На карточке: ${mText}`));
    }
    info.style.cursor = "pointer";
    info.addEventListener("click", () => openTrackDrawer(track));

    const acts = makeEl("div", "track-item-actions");
    if (matches.length > 0) {
      const m = matches[0];
      const markBtn = makeEl("button", "mini-btn cyan", "✓");
      markBtn.type = "button";
      markBtn.title = `Зачеркнуть ${m.cardName} [${m.coord}]`;
      markBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        toggleCellMark(m.cardId, m.cellIndex, true);
        showToast(`Отмечено: ${m.cardName} [${m.coord}]`);
      });
      acts.append(markBtn);
    }
    if (track.preview_url) {
      const active = pState.url === track.preview_url && pState.playing;
      const playBtn = makeEl("button", "mini-btn", active ? "⏸" : "▶");
      playBtn.type = "button";
      playBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        player.toggle(track.preview_url);
        renderTrackList(container, items, { emptyText });
      });
      acts.append(playBtn);
    }
    const lyrBtn = makeEl("button", "mini-btn", "🎤");
    lyrBtn.type = "button";
    lyrBtn.title = "Текст песни";
    lyrBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openTrackDrawer(track, { scrollToLyrics: true });
    });
    acts.append(lyrBtn);

    row.append(img, info, acts);
    container.append(row);
  });
}

async function runShazamSearch(query) {
  const q = (query || "").trim();
  const resEl = $("shazam-search-results");
  if (!q) return;
  resEl.innerHTML = "";
  resEl.append(makeEl("p", "muted", "Ищу в Shazam / iTunes / базе текстов..."));
  try {
    const data = await apiFetch(
      `/api/shazam/search?q=${encodeURIComponent(q)}&mode=${encodeURIComponent(shazamSearchMode)}&limit=12`
    );
    renderTrackList(resEl, data.results || [], { emptyText: "Ничего не найдено. Попробуйте другую фразу." });
  } catch (err) {
    if (err.status === 401) {
      promptForPin(() => runShazamSearch(q));
    } else {
      resEl.innerHTML = "";
      resEl.append(makeEl("p", "error-text", err.message || "Ошибка поиска."));
    }
  }
}

async function runShazamCharts(country = currentChartsCountry) {
  const resEl = $("shazam-search-results");
  resEl.innerHTML = "";
  resEl.append(makeEl("p", "muted", "Загружаю топ-чарт Apple Music / Shazam..."));
  try {
    const data = await apiFetch(`/api/shazam/charts?country=${encodeURIComponent(country)}&limit=25`);
    renderTrackList(resEl, data.results || [], { emptyText: "Чарт временно недоступен." });
  } catch (err) {
    if (err.status === 401) {
      promptForPin(() => runShazamCharts(country));
    } else {
      resEl.innerHTML = "";
      resEl.append(makeEl("p", "error-text", err.message || "Ошибка загрузки чарта."));
    }
  }
}

// --- Library Modal ---
function renderLibrary() {
  const q = $("library-search-input").value.trim().toLowerCase();
  let items = state.library;
  if (libraryFilter === "fav") items = items.filter((it) => it.favorite);
  if (q) {
    items = items.filter(
      (it) =>
        (it.title || "").toLowerCase().includes(q) ||
        (it.artist || "").toLowerCase().includes(q)
    );
  }
  renderTrackList($("library-list"), items, {
    emptyText: libraryFilter === "fav" ? "Пока нет избранных треков." : "История шазамов пока пуста.",
  });
}

// --- Photo Scanner Modal ---
function resetScanModal() {
  scanReviewData = null;
  $("scan-step-pick").classList.remove("hidden");
  $("scan-step-loading").classList.add("hidden");
  $("scan-step-review").classList.add("hidden");
  $("scan-camera-input").value = "";
  $("scan-gallery-input").value = "";
}

async function handleScanFile(file) {
  if (!file) return;
  const gridHint = $("scan-grid-hint").value;
  $("scan-step-pick").classList.add("hidden");
  $("scan-step-review").classList.add("hidden");
  $("scan-step-loading").classList.remove("hidden");

  try {
    const data = await uploadCardPhoto(file, gridHint, getSavedPin());
    scanReviewData = data;
    renderScanReview(data);
    $("scan-step-loading").classList.add("hidden");
    $("scan-step-review").classList.remove("hidden");
  } catch (err) {
    $("scan-step-loading").classList.add("hidden");
    $("scan-step-pick").classList.remove("hidden");
    if (err.status === 401) {
      promptForPin(() => handleScanFile(file));
    } else {
      showToast(err.message || "Ошибка распознавания фото.", 4000);
    }
  }
}

function renderScanReview(data) {
  const rows = data.rows || 5;
  const cols = data.cols || 5;
  $("scan-review-info").textContent = `Сетка ${rows}×${cols} (${rows * cols} ячеек)`;
  $("scan-review-notes").textContent = data.notes || "";
  $("scan-card-name").value = `${getActiveCard()?.name || "Карточка"}`;

  const grid = $("scan-review-grid");
  grid.style.setProperty("--cols", String(cols));
  grid.innerHTML = "";
  data.cells.forEach((cell, idx) => {
    const r = Math.floor(idx / cols);
    const c = idx % cols;
    const box = makeEl("div", "review-cell");
    const head = makeEl("div", "review-cell-head");
    head.append(makeEl("span", "", cellCoord(r, c)));
    const chkWrap = makeEl("label", "");
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = Boolean(cell.already_marked || cell.is_free);
    chk.addEventListener("change", () => {
      cell.already_marked = chk.checked;
    });
    chkWrap.append(chk, document.createTextNode(" ✓"));
    head.append(chkWrap);

    const tIn = document.createElement("input");
    tIn.type = "text";
    tIn.value = cell.title || "";
    tIn.placeholder = "Название";
    tIn.addEventListener("input", () => {
      cell.title = tIn.value;
    });

    const aIn = document.createElement("input");
    aIn.type = "text";
    aIn.className = "rv-artist";
    aIn.value = cell.artist || "";
    aIn.placeholder = "Исполнитель";
    aIn.addEventListener("input", () => {
      cell.artist = aIn.value;
    });

    box.append(head, tIn, aIn);
    grid.append(box);
  });
}

function saveScannedCard(replaceCurrent) {
  if (!scanReviewData) return;
  const name = $("scan-card-name").value.trim() || "Скан";
  const built = createCard(name, scanReviewData.rows, scanReviewData.cols, scanReviewData.cells);
  if (replaceCurrent) {
    const active = getActiveCard();
    active.name = name;
    active.rows = built.rows;
    active.cols = built.cols;
    active.cells = built.cells;
  } else {
    state.cards.push(built);
    state.activeCardId = built.id;
  }
  persist();
  closeModal("modal-scan");
  resetScanModal();
  renderAll();
  showToast(`Карточка «${name}» сохранена (${built.rows}×${built.cols})!`);
}

// --- Cell Editor Modal ---
function openCellEditor(cardId, cellIndex) {
  const card = state.cards.find((c) => c.id === cardId);
  if (!card || !card.cells[cellIndex]) return;
  const cell = card.cells[cellIndex];
  editingCellCtx = { cardId, cellIndex };
  const cols = card.cols || 5;
  $("cell-modal-title").textContent = `Ячейка ${cellCoord(Math.floor(cellIndex / cols), cellIndex % cols)}`;
  $("cell-title-input").value = cell.title || "";
  $("cell-artist-input").value = cell.artist || "";
  $("cell-marked-input").checked = Boolean(cell.marked);
  $("cell-free-input").checked = Boolean(cell.is_free);
  openModal("modal-cell");
}

// --- Winning Pattern Modal ---
function renderPatternModal() {
  const container = $("pattern-options");
  container.innerHTML = "";
  PATTERNS.forEach((p) => {
    const btn = makeEl("button", `pattern-btn${state.pattern === p.id ? " active" : ""}`, p.label);
    btn.type = "button";
    btn.addEventListener("click", () => {
      state.pattern = p.id;
      persist();
      renderPatternModal();
      renderAll();
    });
    container.append(btn);
  });

  const wrap = $("custom-pattern-wrap");
  const grid = $("custom-pattern-grid");
  const card = getActiveCard();
  if (state.pattern === "custom" && card) {
    const rows = card.rows || 5;
    const cols = card.cols || 5;
    if (!Array.isArray(card.customPattern)) card.customPattern = [];
    grid.style.setProperty("--cols", String(cols));
    grid.innerHTML = "";
    for (let i = 0; i < rows * cols; i++) {
      const r = Math.floor(i / cols);
      const c = i % cols;
      const selected = card.customPattern.includes(i);
      const cellBtn = makeEl("button", `cp-cell${selected ? " active" : ""}`, cellCoord(r, c));
      cellBtn.type = "button";
      cellBtn.addEventListener("click", () => {
        const cur = new Set(card.customPattern || []);
        if (cur.has(i)) cur.delete(i);
        else cur.add(i);
        card.customPattern = Array.from(cur).sort((a, b) => a - b);
        persist();
        renderPatternModal();
        renderAll();
        checkAndCelebrate(card);
      });
      grid.append(cellBtn);
    }
    wrap.classList.remove("hidden");
  } else {
    wrap.classList.add("hidden");
  }

  $("opt-auto-mark").checked = Boolean(state.autoMark);
  $("opt-auto-interval").value = String(state.autoIntervalSec || 12);
}

// --- Card Settings Modal ---
function openCardSettings() {
  const card = getActiveCard();
  if (!card) return;
  $("cs-name").value = card.name;
  $("cs-rows").value = String(card.rows);
  $("cs-cols").value = String(card.cols);
  const hasAny = (card.cells || []).some(
    (c) => c && !c.is_free && ((c.title || "").trim() || (c.artist || "").trim())
  );
  $("cs-bulk-text").value = hasAny
    ? card.cells
        .map((c) => {
          if (!c) return "";
          if (c.is_free) return "FREE";
          return c.raw || (c.artist ? `${c.artist} — ${c.title}` : c.title) || "";
        })
        .join("\n")
    : "";
  $("cs-json-area").classList.add("hidden");
  $("btn-cs-json-apply").classList.add("hidden");
  openModal("modal-card-settings");
}

function hasNonDefaultDeck() {
  return state.cards.some(
    (card) =>
      card.cells?.some((c) => c && !c.is_free && (c.marked || (c.title || "").trim() || (c.artist || "").trim()))
  );
}

async function importCardsFromHash(hash) {
  if (!hash || !hash.startsWith("#cards=")) return;
  try {
    const imported = await decodeCardsFromHash(hash);
    if (
      hasNonDefaultDeck() &&
      !confirm(`Импортировать ${imported.cards.length} карт(ы) по ссылке? Текущие карточки будут заменены.`)
    ) {
      return;
    }
    state.cards = imported.cards;
    state.activeCardId = imported.cards[0].id;
    if (imported.goal && PATTERNS.some((p) => p.id === imported.goal)) {
      state.pattern = imported.goal;
    }
    state.celebratedKeys = [];
    undoStack = [];
    currentShazamMatches = [];
    persist();
    renderAll();
    try {
      history.replaceState(null, "", window.location.pathname);
    } catch {
      // ignore
    }
    showToast(`Импортировано карточек: ${imported.cards.length}!`);
  } catch (err) {
    showToast(err.message || "Не удалось прочитать карточки из ссылки.", 3500);
  }
}

// --- Event Wiring ---
function wireEvents() {
  // Close modals
  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.getAttribute("data-close-modal")));
  });
  document.querySelectorAll(".modal").forEach((modal) => {
    modal.addEventListener("click", (ev) => {
      if (ev.target === modal) modal.classList.add("hidden");
    });
  });

  // Top bar buttons
  $("btn-open-scan").addEventListener("click", () => {
    resetScanModal();
    openModal("modal-scan");
  });
  $("btn-open-shazam-search").addEventListener("click", () => {
    openModal("modal-shazam-search");
    if (searchQuery) $("shazam-search-input").value = searchQuery;
  });
  $("btn-open-library").addEventListener("click", () => {
    renderLibrary();
    openModal("modal-library");
  });
  $("btn-share-link").addEventListener("click", async () => {
    try {
      const hash = await encodeCardsToHash(state.cards);
      const url = `${window.location.origin}${window.location.pathname}${hash}`;
      try {
        history.replaceState(null, "", hash);
      } catch {
        // ignore
      }
      try {
        await navigator.clipboard.writeText(url);
        showToast("Ссылка на карточки скопирована!");
      } catch {
        showToast("Ссылка сформирована в адресной строке — скопируйте её из браузера.", 3500);
      }
    } catch (err) {
      showToast(err.message || "Не удалось создать ссылку.");
    }
  });
  $("btn-new-round").addEventListener("click", resetAllCardsMarks);
  $("btn-open-closest").addEventListener("click", openClosestModal);
  $("btn-open-goal").addEventListener("click", () => {
    renderPatternModal();
    openModal("modal-goal");
  });
  $("btn-open-rules").addEventListener("click", () => {
    openModal("modal-rules");
  });
  $("btn-goal-pill").addEventListener("click", () => {
    renderPatternModal();
    openModal("modal-goal");
  });
  $("btn-wakelock").addEventListener("click", () => setWakeLock(!wakeLockSentinel));
  $("btn-open-pin").addEventListener("click", () => promptForPin(null));

  // Card tabs controls
  $("btn-card-settings").addEventListener("click", openCardSettings);
  $("btn-add-card").addEventListener("click", () => {
    const num = state.cards.length + 1;
    const card = createCard(`Карточка ${num}`, 5, 5);
    state.cards.push(card);
    state.activeCardId = card.id;
    persist();
    renderAll();
  });

  // Undo & Edit Mode
  $("btn-undo").addEventListener("click", undoLastMark);
  $("btn-toggle-edit-mode").addEventListener("click", () => {
    editMode = !editMode;
    renderAll();
  });

  // Empty card quick actions
  $("btn-empty-scan").addEventListener("click", () => {
    resetScanModal();
    openModal("modal-scan");
  });
  $("btn-empty-paste").addEventListener("click", openCardSettings);
  $("btn-empty-demo").addEventListener("click", () => {
    const card = getActiveCard();
    card.rows = 5;
    card.cols = 5;
    card.cells = buildDemoCells();
    persist();
    renderAll();
    showToast("Демо-карточка загружена!");
  });

  // Floating Shazam Banner
  $("btn-close-sb").addEventListener("click", () => {
    currentShazamTrack = null;
    currentShazamMatches = [];
    renderAll();
  });
  $("btn-sb-preview").addEventListener("click", () => {
    if (currentShazamTrack?.preview_url) {
      player.toggle(currentShazamTrack.preview_url);
      renderShazamBanner();
    }
  });
  $("btn-sb-lyrics").addEventListener("click", () => {
    if (currentShazamTrack) openTrackDrawer(currentShazamTrack, { scrollToLyrics: true });
  });
  $("btn-sb-details").addEventListener("click", () => {
    if (currentShazamTrack) openTrackDrawer(currentShazamTrack);
  });
  $("btn-sb-fav").addEventListener("click", () => {
    if (!currentShazamTrack) return;
    const k = trackKey(currentShazamTrack);
    let entry = state.library.find((it) => trackKey(it) === k);
    if (!entry) entry = upsertLibraryTrack(state, currentShazamTrack, currentShazamMatches.length);
    entry.favorite = !entry.favorite;
    persist();
    renderShazamBanner();
    showToast(entry.favorite ? "Добавлено в избранное ★" : "Убрано из избранного");
  });

  // Bottom Listen / Auto / Search
  $("btn-shazam-listen").addEventListener("click", () => {
    if (autoShazamActive) stopAutoShazam();
    ensurePinThen(() => runSingleListen({ fromAuto: false }));
  });
  $("btn-shazam-auto").addEventListener("click", () => {
    if (autoShazamActive) {
      stopAutoShazam();
    } else {
      ensurePinThen(() => startAutoShazam());
    }
  });
  $("btn-stop-auto").addEventListener("click", stopAutoShazam);

  const searchInput = $("search-input");
  searchInput.addEventListener("input", () => {
    searchQuery = searchInput.value.trim();
    $("btn-clear-search").classList.toggle("hidden", !searchQuery);
    $("btn-search-in-shazam").classList.toggle("hidden", !searchQuery);
    renderTabs();
    renderGrid();
  });
  $("btn-clear-search").addEventListener("click", () => {
    searchInput.value = "";
    searchQuery = "";
    $("btn-clear-search").classList.add("hidden");
    $("btn-search-in-shazam").classList.add("hidden");
    renderTabs();
    renderGrid();
  });
  $("btn-search-in-shazam").addEventListener("click", () => {
    if (!searchQuery) return;
    $("shazam-search-input").value = searchQuery;
    openModal("modal-shazam-search");
    ensurePinThen(() => runShazamSearch(searchQuery));
  });

  // Scan inputs
  $("scan-camera-input").addEventListener("change", (ev) => {
    const f = ev.target.files?.[0];
    if (f) ensurePinThen(() => handleScanFile(f));
  });
  $("scan-gallery-input").addEventListener("change", (ev) => {
    const f = ev.target.files?.[0];
    if (f) ensurePinThen(() => handleScanFile(f));
  });
  $("btn-scan-replace").addEventListener("click", () => saveScannedCard(true));
  $("btn-scan-create").addEventListener("click", () => saveScannedCard(false));
  $("btn-scan-retry").addEventListener("click", resetScanModal);

  // Shazam search modal
  $("shazam-search-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const q = $("shazam-search-input").value.trim();
    if (q) ensurePinThen(() => runShazamSearch(q));
  });
  $("shazam-search-modes").querySelectorAll(".mode-pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      shazamSearchMode = pill.getAttribute("data-mode");
      $("shazam-search-modes").querySelectorAll(".mode-pill").forEach((p) => p.classList.remove("active"));
      pill.classList.add("active");
      const isCharts = shazamSearchMode === "charts";
      $("charts-country-row").classList.toggle("hidden", !isCharts);
      if (isCharts) {
        ensurePinThen(() => runShazamCharts(currentChartsCountry));
        return;
      }
      const q = $("shazam-search-input").value.trim();
      if (q) ensurePinThen(() => runShazamSearch(q));
    });
  });
  $("charts-country-row").querySelectorAll(".mode-pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      currentChartsCountry = pill.getAttribute("data-country") || "ee";
      $("charts-country-row").querySelectorAll(".mode-pill").forEach((p) => p.classList.remove("active"));
      pill.classList.add("active");
      if (shazamSearchMode === "charts") {
        ensurePinThen(() => runShazamCharts(currentChartsCountry));
      }
    });
  });
  $("shazam-audio-file").addEventListener("change", async (ev) => {
    const f = ev.target.files?.[0];
    if (!f) return;
    ensurePinThen(async () => {
      showToast("Распознаю аудиофайл...");
      try {
        await recognizeBlob(f, f.name, { fromAuto: false });
        closeModal("modal-shazam-search");
      } catch (err) {
        if (err.status === 401) promptForPin(null);
        else showToast(err.message || "Ошибка распознавания файла.");
      } finally {
        ev.target.value = "";
      }
    });
  });

  // Library modal
  $("library-filter-tabs").querySelectorAll(".mode-pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      libraryFilter = pill.getAttribute("data-filter");
      $("library-filter-tabs").querySelectorAll(".mode-pill").forEach((p) => p.classList.remove("active"));
      pill.classList.add("active");
      renderLibrary();
    });
  });
  $("library-search-input").addEventListener("input", renderLibrary);
  $("btn-library-recheck").addEventListener("click", () => {
    let totalHits = 0;
    state.library.forEach((track) => {
      const m = findMatchesAcrossCards(state.cards, track.title, track.artist, 0.62);
      track.matchedCount = m.length;
      if (m.length) totalHits += m.length;
    });
    persist();
    renderLibrary();
    showToast(`Проверено! Всего совпадений по карточкам: ${totalHits}`);
  });
  $("btn-library-copy").addEventListener("click", async () => {
    if (!state.library.length) {
      showToast("История пуста.");
      return;
    }
    const text = state.library
      .map((t, i) => `${i + 1}. ${t.artist} — ${t.title}`)
      .join("\n");
    try {
      await navigator.clipboard.writeText(text);
      showToast("Плейлист скопирован в буфер обмена!");
    } catch {
      showToast("Не удалось скопировать.");
    }
  });
  $("btn-library-clear").addEventListener("click", () => {
    if (!state.library.length) return;
    if (!confirm("Очистить всю историю шазамов?")) return;
    state.library = [];
    persist();
    renderLibrary();
    renderHeaderBadges();
  });

  // Goal & Shazam settings
  $("opt-auto-mark").addEventListener("change", (ev) => {
    state.autoMark = Boolean(ev.target.checked);
    persist();
  });
  $("opt-auto-interval").addEventListener("change", (ev) => {
    state.autoIntervalSec = parseInt(ev.target.value, 10) || 12;
    persist();
  });

  // Card settings
  $("btn-cs-save-meta").addEventListener("click", () => {
    const card = getActiveCard();
    const newName = $("cs-name").value.trim() || card.name;
    const newRows = Math.max(2, Math.min(8, parseInt($("cs-rows").value, 10) || 5));
    const newCols = Math.max(2, Math.min(8, parseInt($("cs-cols").value, 10) || 5));
    const resized = createCard(newName, newRows, newCols, card.cells);
    card.name = newName;
    card.rows = resized.rows;
    card.cols = resized.cols;
    card.cells = resized.cells;
    persist();
    renderAll();
    closeModal("modal-card-settings");
    showToast("Карточка обновлена.");
  });
  $("btn-cs-apply-bulk").addEventListener("click", () => {
    const card = getActiveCard();
    const rawText = $("cs-bulk-text").value;
    if (!rawText.trim()) {
      showToast("Вставьте хотя бы одну строку.");
      return;
    }
    try {
      const updated = applySongListToCard(
        card,
        $("cs-name").value,
        $("cs-rows").value,
        $("cs-cols").value,
        rawText
      );
      const idx = state.cards.findIndex((c) => c.id === card.id);
      if (idx >= 0) state.cards[idx] = updated;
      persist();
      renderAll();
      closeModal("modal-card-settings");
      const filled = updated.cells.filter((c) => c && !c.is_free && (c.title || c.artist)).length;
      showToast(`Заполнено песен: ${filled} (существующие отметки сохранены)`);
    } catch (err) {
      showToast(err.message || "Не удалось применить список.");
    }
  });
  $("btn-cs-clear-marks").addEventListener("click", () => {
    const card = getActiveCard();
    card.cells.forEach((c) => {
      c.marked = Boolean(c.is_free);
    });
    state.celebratedKeys = state.celebratedKeys.filter((k) => !k.startsWith(`${card.id}:`));
    persist();
    renderAll();
    showToast("Отметки сняты (новый раунд).");
  });
  $("btn-cs-load-demo").addEventListener("click", () => {
    const card = getActiveCard();
    card.rows = 5;
    card.cols = 5;
    card.cells = buildDemoCells();
    persist();
    renderAll();
    closeModal("modal-card-settings");
    showToast("Демо-набор загружен!");
  });
  $("btn-cs-export").addEventListener("click", async () => {
    const json = JSON.stringify(getActiveCard());
    const area = $("cs-json-area");
    area.value = json;
    area.classList.remove("hidden");
    $("btn-cs-json-apply").classList.add("hidden");
    try {
      await navigator.clipboard.writeText(json);
      showToast("JSON карточки скопирован!");
    } catch {
      showToast("Скопируйте JSON из поля ниже.");
    }
  });
  $("btn-cs-import").addEventListener("click", () => {
    const area = $("cs-json-area");
    area.value = "";
    area.classList.remove("hidden");
    $("btn-cs-json-apply").classList.remove("hidden");
    area.focus();
  });
  $("btn-cs-json-apply").addEventListener("click", () => {
    try {
      const parsed = JSON.parse($("cs-json-area").value);
      if (!parsed || !Array.isArray(parsed.cells)) throw new Error("Неверный формат");
      const imported = createCard(
        String(parsed.name || "Импорт"),
        Math.max(2, Math.min(8, parseInt(parsed.rows, 10) || 5)),
        Math.max(2, Math.min(8, parseInt(parsed.cols, 10) || 5)),
        parsed.cells
      );
      state.cards.push(imported);
      state.activeCardId = imported.id;
      persist();
      renderAll();
      closeModal("modal-card-settings");
      showToast(`Карточка «${imported.name}» импортирована!`);
    } catch {
      showToast("Ошибка чтения JSON карточки.");
    }
  });
  $("btn-cs-delete").addEventListener("click", () => {
    if (state.cards.length <= 1) {
      showToast("Нельзя удалить последнюю карточку.");
      return;
    }
    const card = getActiveCard();
    if (!confirm(`Удалить карточку «${card.name}»?`)) return;
    state.cards = state.cards.filter((c) => c.id !== card.id);
    state.activeCardId = state.cards[0].id;
    persist();
    renderAll();
    closeModal("modal-card-settings");
  });

  // Cell editor modal
  $("btn-cell-save").addEventListener("click", () => {
    if (!editingCellCtx) return;
    const card = state.cards.find((c) => c.id === editingCellCtx.cardId);
    const cell = card?.cells[editingCellCtx.cellIndex];
    if (!cell) return;
    cell.title = $("cell-title-input").value.trim();
    cell.artist = $("cell-artist-input").value.trim();
    cell.is_free = $("cell-free-input").checked;
    cell.marked = cell.is_free || $("cell-marked-input").checked;
    cell.raw = cell.artist ? `${cell.artist} — ${cell.title}` : cell.title;
    persist();
    closeModal("modal-cell");
    renderAll();
    if (cell.marked) checkAndCelebrate(card);
  });
  $("btn-cell-lyrics").addEventListener("click", () => {
    const title = $("cell-title-input").value.trim();
    const artist = $("cell-artist-input").value.trim();
    if (!title) {
      showToast("Введите название песни.");
      return;
    }
    closeModal("modal-cell");
    ensurePinThen(() => openTrackDrawer({ title, artist, lyrics: [] }, { scrollToLyrics: true }));
  });

  // PIN form
  $("pin-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const pin = $("pin-input").value.trim();
    const errEl = $("pin-error");
    errEl.classList.add("hidden");
    try {
      const resp = await fetch("/api/pin/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pin }),
      });
      if (!resp.ok) {
        const d = await resp.json().catch(() => ({}));
        errEl.textContent = d.detail || "Неверный PIN-код.";
        errEl.classList.remove("hidden");
        return;
      }
      setSavedPin(pin);
      closeModal("modal-pin");
      renderHeaderBadges();
      showToast("PIN подтверждён!");
      if (pendingPinAction) {
        const fn = pendingPinAction;
        pendingPinAction = null;
        fn();
      }
    } catch {
      errEl.textContent = "Ошибка сети при проверке PIN.";
      errEl.classList.remove("hidden");
    }
  });

  // Bingo overlay
  $("btn-bingo-continue").addEventListener("click", () => {
    $("bingo-overlay").classList.add("hidden");
  });

  // Page lifecycle / hash import cleanup
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && (recorder.isRecording || autoShazamActive)) {
      stopAutoShazam();
    }
  });
  window.addEventListener("pagehide", () => {
    stopAutoShazam();
    player?.stop();
  });
  window.addEventListener("hashchange", () => {
    if (window.location.hash.startsWith("#cards=")) {
      importCardsFromHash(window.location.hash);
    }
  });
}

// --- Boot ---
async function init() {
  player = new PreviewPlayer($("preview-audio"));
  player.onChange(() => renderShazamBanner());
  const mcpEl = $("mcp-endpoint-url");
  if (mcpEl) mcpEl.textContent = `${window.location.origin}/mcp`;
  wireEvents();
  renderAll();
  if (window.location.hash.startsWith("#cards=")) {
    await importCardsFromHash(window.location.hash);
  }
  try {
    const resp = await fetch("/api/config");
    if (resp.ok) {
      serverConfig = await resp.json();
      if (serverConfig.brand_name) {
        const bn = $("brand-name");
        if (bn) bn.textContent = serverConfig.brand_name;
        document.title = `${serverConfig.brand_name} · ЗаеБинго & Shazam`;
      }
    }
  } catch {
    // keep defaults
  }
}

init();
