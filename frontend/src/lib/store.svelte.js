import { AudioRecorderController, PreviewPlayer } from "./audio.js";
import {
  PRIZE_COUNT,
  cellHasSong,
  evaluateCard,
  getPrizeLedger,
  isCellClosed,
  normalizePrizeMarks,
} from "./bingo.js";
import { parseSyncedLyrics } from "./lyrics.js";
import {
  cellCoord,
  findMatchesAcrossCards,
  normalizePhonetic,
  searchCardsLocal,
} from "./matcher.js";
import { downloadCardsPdf } from "./pdf.js";
import { uploadCardPhoto } from "./scanner.js";
import {
  applySongListToCard,
  cellTextKey,
  decodeCardsFromHash,
  encodeCardsToHash,
  normalizeImportedCard,
} from "./share.js";
import {
  buildDemoCells,
  createCard,
  getSavedPin,
  loadState,
  saveState,
  setSavedPin,
  upsertLibraryTrack,
} from "./storage.js";
import { apiFetch, trackKey, vibrate } from "./api.js";

function clampDim(val, fallback) {
  return Math.max(2, Math.min(9, parseInt(val, 10) || fallback));
}

export function createGameStore(recorder = new AudioRecorderController()) {
  let game = $state(loadState());
  let serverConfig = $state({
    pin_required: true,
    ocr_available: true,
    shazam_available: true,
    db_enabled: false,
    brand_name: "",
  });
  let savedPin = $state(getSavedPin());
  let undoStack = $state([]);
  let searchQuery = $state("");
  let editMode = $state(false);
  let shazamTrack = $state(null);
  let shazamMatches = $state([]);
  let autoShazamActive = $state(false);
  let autoStatusText = $state("Авто-Шазам активен");
  let recording = $state(false);
  let busy = $state(false);
  let meterBars = $state(new Array(10).fill(4));
  let meterCountdown = $state("6с");
  let wakeLockActive = $state(false);

  let activeModal = $state(null);
  let pinInput = $state("");
  let pinError = $state("");
  let pendingPinAction = null;

  let scanStep = $state("pick");
  let scanGridHint = $state("auto");
  let scanReviewData = $state(null);
  let scanCardName = $state("");

  let editingCellCtx = $state(null);

  let shazamSearchMode = $state("all");
  let chartsCountry = $state("ee");
  let searchInput = $state("");
  let searchResults = $state([]);
  let searchStatus = $state({ type: "idle", text: "" });

  let libraryFilter = $state("all");
  let libraryQuery = $state("");

  let toastText = $state("");
  let bingoOverlay = $state(null);

  let drawerTrack = $state(null);
  let drawerKaraoke = $state(false);
  let drawerLyricsDone = $state(false);
  let drawerLyricsError = $state("");

  let playerState = $state({ url: null, playing: false, currentTime: 0, progress: 0 });

  let player = null;
  let lastAutoTrackKey = "";
  let autoCycleTimer = null;
  let autoCountdownTimer = null;
  let wakeLockSentinel = null;
  let toastTimer = null;

  const activeCard = $derived(game.cards.find((c) => c.id === game.activeCardId) || game.cards[0]);
  const prizeLedger = $derived(getPrizeLedger(game.prizeMarks));
  const evalRes = $derived(evaluateCard(activeCard, game.prizeMarks));
  const localMatches = $derived(searchQuery ? searchCardsLocal(game.cards, searchQuery) : []);

  const otherTabsHits = $derived.by(() => {
    const out = [];
    for (const card of game.cards) {
      if (card.id === activeCard.id) continue;
      const hitCount =
        localMatches.filter((m) => m.cardId === card.id).length +
        shazamMatches.filter((m) => m.cardId === card.id).length;
      if (searchQuery && hitCount > 0) out.push([card.name, hitCount]);
    }
    return out;
  });

  function filterUnmarked(matches) {
    return matches.filter((m) => {
      const card = game.cards.find((c) => c.id === m.cardId);
      const cell = card && card.cells[m.cellIndex];
      return Boolean(cell && cellHasSong(cell) && !cell.marked);
    });
  }

  const unmarkedLocal = $derived(searchQuery ? filterUnmarked(localMatches) : []);
  const unmarkedShazam = $derived(filterUnmarked(shazamMatches));

  const progressText = $derived.by(() => {
    if (evalRes.allExhausted) {
      return `Призы за этот бланк разыграны · ${evalRes.markedCount}/${evalRes.totalCount}`;
    }
    if (evalRes.isBingo) {
      return `🎉 «${evalRes.primaryWin.call}» (${evalRes.primaryWin.lineName}) · ${evalRes.markedCount}/${evalRes.totalCount}`;
    }
    if (evalRes.nextTarget && evalRes.nextTarget.missing.length <= 2) {
      return `🔥 ${evalRes.nextTarget.missing.length} до «${evalRes.nextTarget.call}» (${evalRes.nextTarget.name}) · ${evalRes.markedCount}/${evalRes.totalCount}`;
    }
    return `Отмечено ${evalRes.markedCount}/${evalRes.totalCount}`;
  });

  const progressHot = $derived(
    !evalRes.allExhausted &&
      (evalRes.isBingo || Boolean(evalRes.nextTarget && evalRes.nextTarget.missing.length <= 2))
  );

  const filteredLibrary = $derived.by(() => {
    let items = game.library;
    if (libraryFilter === "fav") items = items.filter((it) => it.favorite);
    const q = libraryQuery.trim().toLowerCase();
    if (q) {
      items = items.filter(
        (it) =>
          (it.title || "").toLowerCase().includes(q) ||
          (it.artist || "").toLowerCase().includes(q)
      );
    }
    return items;
  });

  function persist() {
    saveState(game);
  }

  function showToast(msg, ms = 2600) {
    toastText = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastText = "";
    }, ms);
  }

  function openModal(name) {
    activeModal = name;
  }

  function closeModal() {
    activeModal = null;
  }

  function isFavorite(track) {
    const k = trackKey(track);
    return game.library.some((item) => trackKey(item) === k && item.favorite);
  }

  function checkAndCelebrate(card) {
    const res = evaluateCard(card, game.prizeMarks);
    const freshWins = res.completedWins.filter((w) => !game.celebratedKeys.includes(w.winKey));
    if (freshWins.length === 0) return;

    freshWins.forEach((w) => game.celebratedKeys.push(w.winKey));
    persist();
    vibrate([120, 60, 120, 60, 240]);

    const win = freshWins[0];
    const cols = card.cols;
    const songs = win.cells.map((idx) => {
      const c = card.cells[idx];
      const coord = cellCoord(Math.floor(idx / cols), idx % cols);
      return `[${coord}] ${cellTextKey(c)}`;
    });

    bingoOverlay = {
      cardId: card.id,
      meta: `${card.name} · ${win.lineName}`,
      ruleLabel: win.ruleLabel,
      phrase: win.call,
      remaining: win.remaining,
      nextSlotIndex: win.nextSlotIndex,
      songs,
      extraWins: freshWins.slice(1).map((w) => `${w.lineName} · «${w.call}»`),
    };
  }

  function selectCard(cardId) {
    game.activeCardId = cardId;
    persist();
  }

  function addCard() {
    const card = createCard(`Карточка ${game.cards.length + 1}`, 4, 9);
    game.cards.push(card);
    game.activeCardId = card.id;
    persist();
  }

  function toggleCellMark(cardId, cellIndex, forceState = null) {
    const card = game.cards.find((c) => c.id === cardId);
    const cell = card && card.cells[cellIndex];
    if (!cell) return;
    if (!cellHasSong(cell)) {
      if (cell.marked) {
        cell.marked = false;
        persist();
      } else {
        showToast("Пустая клетка не засчитывается.");
      }
      return;
    }

    const prev = Boolean(cell.marked);
    const next = forceState === null ? !prev : Boolean(forceState);
    if (prev === next) return;

    if (!next) {
      undoStack.push({ cardId, cellIndex, prev });
      if (undoStack.length > 50) undoStack.shift();
      cell.marked = false;
      vibrate(10);
      persist();
      return;
    }

    const songNorm = normalizePhonetic(cellTextKey(cell));
    const batch = [{ cardId, cellIndex, prev: false }];
    const touched = Object.create(null);
    cell.marked = true;
    touched[card.id] = card;

    for (const otherCard of game.cards) {
      otherCard.cells.forEach((otherCell, otherIdx) => {
        if (otherCard.id === cardId && otherIdx === cellIndex) return;
        if (!cellHasSong(otherCell) || otherCell.marked) return;
        if (normalizePhonetic(cellTextKey(otherCell)) === songNorm) {
          otherCell.marked = true;
          batch.push({ cardId: otherCard.id, cellIndex: otherIdx, prev: false });
          touched[otherCard.id] = otherCard;
        }
      });
    }

    undoStack.push(batch.length === 1 ? batch[0] : batch);
    if (undoStack.length > 50) undoStack.shift();
    vibrate(20);
    persist();
    for (const touchedCard of Object.values(touched)) {
      checkAndCelebrate(touchedCard);
    }
    if (batch.length > 1) {
      showToast(`Общая песня: отмечено еще на ${batch.length - 1} кл.`);
    }
  }

  function applyBatchMark(matches) {
    const seen = Object.create(null);
    const batch = [];
    const touched = Object.create(null);
    for (const m of matches) {
      const key = `${m.cardId}:${m.cellIndex}`;
      if (seen[key]) continue;
      seen[key] = true;
      const card = game.cards.find((c) => c.id === m.cardId);
      const cell = card && card.cells[m.cellIndex];
      if (!cell || !cellHasSong(cell) || cell.marked) continue;
      batch.push({ cardId: m.cardId, cellIndex: m.cellIndex, prev: false });
      cell.marked = true;
      touched[card.id] = card;
    }
    if (!batch.length) return;
    undoStack.push(batch);
    if (undoStack.length > 50) undoStack.shift();
    vibrate(25);
    persist();
    for (const card of Object.values(touched)) checkAndCelebrate(card);
    showToast(`Отмечено на карточках: ${batch.length}`);
  }

  function undoLastMark() {
    const last = undoStack.pop();
    if (!last) return;
    const entries = Array.isArray(last) ? last : [last];
    for (const item of entries) {
      const card = game.cards.find((c) => c.id === item.cardId);
      card.cells[item.cellIndex].marked = item.prev;
    }
    persist();
    showToast(entries.length > 1 ? `Отменено отметок: ${entries.length}.` : "Отметка возвращена.");
  }

  function togglePrizeSlot(slotIndex) {
    if (slotIndex < 0 || slotIndex >= PRIZE_COUNT) return;
    const next = normalizePrizeMarks(game.prizeMarks);
    next[slotIndex] = !next[slotIndex];
    game.prizeMarks = next;
    persist();
    if (!next[slotIndex]) {
      checkAndCelebrate(activeCard);
    }
  }

  function claimPrizeForOverlay() {
    if (!bingoOverlay) return;
    const slot = bingoOverlay.nextSlotIndex;
    const phrase = bingoOverlay.phrase;
    if (slot >= 0) {
      const next = normalizePrizeMarks(game.prizeMarks);
      next[slot] = true;
      game.prizeMarks = next;
      persist();
      showToast(`Приз «${phrase}» отмечен!`);
    }
    bingoOverlay = null;
  }

  function resetAllCardsMarks() {
    if (!window.confirm("Начать новый раунд и снять все отметки со всех карточек?")) return;
    undoStack = [];
    shazamMatches = [];
    game.celebratedKeys = [];
    game.prizeMarks = new Array(PRIZE_COUNT).fill(false);
    game.cards.forEach((card) => {
      card.cells.forEach((c) => {
        c.marked = false;
      });
    });
    persist();
    showToast("Новый раунд! Все отметки и призы сброшены.");
  }

  function loadDemoIntoActiveCard() {
    activeCard.cells = buildDemoCells(activeCard.rows, activeCard.cols);
    persist();
    if (activeModal === "card-settings") closeModal();
    showToast(`Демо-песни (${activeCard.rows}×${activeCard.cols}) загружены!`);
  }

  function updateCardMeta(name, rowsRaw, colsRaw) {
    const newName = String(name).trim() || activeCard.name;
    const newRows = clampDim(rowsRaw, activeCard.rows);
    const newCols = clampDim(colsRaw, activeCard.cols);
    const resized = createCard(newName, newRows, newCols, activeCard.cells);
    activeCard.name = newName;
    activeCard.rows = resized.rows;
    activeCard.cols = resized.cols;
    activeCard.cells = resized.cells;
    persist();
    closeModal();
    showToast("Карточка обновлена.");
  }

  function applyBulkSongs(name, rowsRaw, colsRaw, rawText) {
    if (!String(rawText).trim()) {
      showToast("Вставьте хотя бы одну строку.");
      return;
    }
    try {
      const updated = applySongListToCard(activeCard, name, rowsRaw, colsRaw, rawText);
      const idx = game.cards.findIndex((c) => c.id === activeCard.id);
      game.cards[idx] = updated;
      persist();
      closeModal();
      const filled = updated.cells.filter((c) => cellHasSong(c)).length;
      showToast(`Заполнено песен: ${filled} (существующие отметки сохранены)`);
    } catch (err) {
      showToast(err.message);
    }
  }

  function clearActiveCardMarks() {
    activeCard.cells.forEach((c) => {
      c.marked = false;
    });
    game.celebratedKeys = game.celebratedKeys.filter((k) => !k.startsWith(`${activeCard.id}:`));
    persist();
    showToast("Отметки сняты (новый раунд).");
  }

  function importCardJson(rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (!parsed || !Array.isArray(parsed.cells)) throw new Error("bad");
      const imported = createCard(
        String(parsed.name || "Импорт"),
        clampDim(parsed.rows, 4),
        clampDim(parsed.cols, 9),
        parsed.cells
      );
      game.cards.push(imported);
      game.activeCardId = imported.id;
      persist();
      closeModal();
      showToast(`Карточка «${imported.name}» импортирована!`);
    } catch {
      showToast("Ошибка чтения JSON карточки.");
    }
  }

  function deleteActiveCard() {
    if (game.cards.length <= 1) {
      showToast("Нельзя удалить последнюю карточку.");
      return;
    }
    const target = activeCard;
    if (!window.confirm(`Удалить карточку «${target.name}»?`)) return;
    game.cards = game.cards.filter((c) => c.id !== target.id);
    game.activeCardId = game.cards[0].id;
    persist();
    closeModal();
  }

  function openCellEditor(cardId, cellIndex) {
    editingCellCtx = { cardId, cellIndex };
    openModal("cell");
  }

  function saveCellEdit(title, artist, isMarked) {
    const card = game.cards.find((c) => c.id === editingCellCtx.cardId);
    const cell = card.cells[editingCellCtx.cellIndex];
    cell.title = title.trim();
    cell.artist = artist.trim();
    cell.marked = cellHasSong(cell) && Boolean(isMarked);
    cell.raw = cell.artist ? `${cell.artist} — ${cell.title}` : cell.title;
    persist();
    closeModal();
    if (cell.marked) checkAndCelebrate(card);
  }

  function setAutoMark(val) {
    game.autoMark = Boolean(val);
    persist();
  }

  function setAutoInterval(val) {
    game.autoIntervalSec = parseInt(val, 10) || 12;
    persist();
  }

  async function setWakeLock(enable) {
    if (!enable) {
      if (wakeLockSentinel) {
        try {
          await wakeLockSentinel.release();
        } catch {
          // ignore
        }
        wakeLockSentinel = null;
      }
      wakeLockActive = false;
      return;
    }
    if (!("wakeLock" in navigator)) {
      showToast("Браузер не поддерживает удержание экрана.");
      return;
    }
    try {
      wakeLockSentinel = await navigator.wakeLock.request("screen");
      wakeLockActive = true;
      wakeLockSentinel.addEventListener("release", () => {
        wakeLockSentinel = null;
        wakeLockActive = false;
      });
    } catch {
      wakeLockActive = false;
    }
  }

  function promptForPin(onSuccess = null) {
    pendingPinAction = onSuccess;
    pinError = "";
    pinInput = savedPin;
    openModal("pin");
  }

  function ensurePinThen(action) {
    if (serverConfig.pin_required && !savedPin) {
      promptForPin(action);
      return;
    }
    action();
  }

  async function submitPin() {
    const pin = pinInput.trim();
    pinError = "";
    try {
      const resp = await fetch("/api/pin/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pin }),
      });
      if (!resp.ok) {
        const d = await resp.json().catch(() => ({}));
        pinError = d.detail || "Неверный PIN-код.";
        return;
      }
      savedPin = pin;
      setSavedPin(pin);
      closeModal();
      showToast("PIN подтверждён!");
      if (pendingPinAction) {
        const fn = pendingPinAction;
        pendingPinAction = null;
        fn();
      }
    } catch {
      pinError = "Ошибка сети при проверке PIN.";
    }
  }

  function toggleFavorite(track) {
    const k = trackKey(track);
    let entry = game.library.find((it) => trackKey(it) === k);
    if (!entry) entry = upsertLibraryTrack(game, track, shazamMatches.length);
    entry.favorite = !entry.favorite;
    persist();
    showToast(entry.favorite ? "Добавлено в избранное ★" : "Убрано из избранного");
  }

  function handleRecognizedTrack(track, { fromAuto = false } = {}) {
    const key = trackKey(track);
    if (fromAuto && key === lastAutoTrackKey) return;
    lastAutoTrackKey = key;

    const matches = findMatchesAcrossCards(game.cards, track.title, track.artist, 0.62);
    upsertLibraryTrack(game, track, matches.length);
    shazamTrack = track;
    shazamMatches = matches;

    if (matches.length > 0) {
      vibrate([90, 40, 90]);
      if (game.autoMark) {
        let autoMarked = 0;
        for (const m of matches) {
          if (m.score >= 0.8) {
            const card = game.cards.find((c) => c.id === m.cardId);
            if (!card.cells[m.cellIndex].marked) {
              toggleCellMark(m.cardId, m.cellIndex, true);
              autoMarked++;
            }
          }
        }
        if (autoMarked > 0) showToast(`Авто-отмечено: ${track.title} (${autoMarked})!`);
      } else if (matches[0].cardId !== activeCard.id) {
        showToast(`Есть совпадение на «${matches[0].cardName}» [${matches[0].coord}]!`);
      } else {
        showToast(`Найдено: ${track.title} [${matches[0].coord}]!`);
      }
    } else if (fromAuto) {
      showToast(`🎧 ${track.artist} — ${track.title}`);
    }

    persist();
  }

  async function recognizeBlob(blob, filename, { fromAuto = false } = {}) {
    const fd = new FormData();
    fd.append("audio", blob, filename);
    const data = await apiFetch("/api/recognize", savedPin, { method: "POST", body: fd });
    if (data.matched && data.track) {
      handleRecognizedTrack(data.track, { fromAuto });
      return true;
    }
    if (!fromAuto) showToast("Песня не распознана. Поднесите телефон ближе к колонке и попробуйте снова.");
    return false;
  }

  function updateMeter(bars) {
    meterBars = bars.map((v) => Math.max(4, Math.round(v * 18)));
  }

  async function runSingleListen({ fromAuto = false } = {}) {
    if (recorder.isRecording) {
      recorder.stopEarly();
      return;
    }
    recording = true;
    busy = false;
    meterCountdown = "6с";
    if (fromAuto) autoStatusText = "Авто-Шазам: слушаю эфир...";

    try {
      const sample = await recorder.recordSample({
        durationMs: 6000,
        onLevel: updateMeter,
        onTick: (sec) => {
          meterCountdown = `${sec}с`;
        },
      });
      recording = false;
      if (!sample || sample.blob.size < 512) return;
      if (!sample.hadSignal) {
        if (fromAuto) autoStatusText = "Авто-Шазам: тишина в эфире...";
        else showToast("Микрофон не уловил звук (тишина). Проверьте разрешение и громкость.", 3500);
        return;
      }
      busy = true;
      if (fromAuto) autoStatusText = "Авто-Шазам: распознаю трек...";
      await recognizeBlob(sample.blob, sample.filename, { fromAuto });
    } catch (err) {
      recording = false;
      if (err.status === 401) {
        stopAutoShazam();
        promptForPin(() => runSingleListen({ fromAuto: false }));
      } else if (!fromAuto) {
        showToast(err.message || "Не удалось записать аудио.", 3600);
      } else {
        autoStatusText = `Авто-Шазам: ${err.message || "ошибка"}`;
      }
    } finally {
      recording = false;
      busy = false;
    }
  }

  function scheduleNextAutoCycle() {
    if (!autoShazamActive) return;
    const waitSec = Math.max(4, game.autoIntervalSec - 6);
    let left = waitSec;
    autoStatusText = `Авто-Шазам: пауза ${left}с...`;
    clearInterval(autoCountdownTimer);
    autoCountdownTimer = setInterval(() => {
      left = Math.max(1, left - 1);
      autoStatusText = `Авто-Шазам: пауза ${left}с...`;
    }, 1000);

    clearTimeout(autoCycleTimer);
    autoCycleTimer = setTimeout(async () => {
      clearInterval(autoCountdownTimer);
      await runSingleListen({ fromAuto: true });
      scheduleNextAutoCycle();
    }, waitSec * 1000);
  }

  async function startAutoShazam() {
    if (autoShazamActive) return;
    autoShazamActive = true;
    await setWakeLock(true);
    await runSingleListen({ fromAuto: true });
    scheduleNextAutoCycle();
  }

  function stopAutoShazam() {
    autoShazamActive = false;
    clearTimeout(autoCycleTimer);
    clearInterval(autoCountdownTimer);
    if (recorder.isRecording) recorder.cancel();
    recording = false;
    busy = false;
  }

  function togglePreview(url) {
    if (player) player.toggle(url);
  }

  async function openTrackDrawer(track) {
    drawerTrack = { ...track, lyrics: Array.isArray(track.lyrics) ? [...track.lyrics] : [] };
    drawerKaraoke = parseSyncedLyrics(track.synced_lyrics).length > 0;
    drawerLyricsDone = drawerTrack.lyrics.length > 0;
    drawerLyricsError = "";
    openModal("track");

    const needsPlain = drawerTrack.lyrics.length === 0;
    const needsSyncedOnly =
      !needsPlain && !drawerTrack.synced_lyrics && Boolean(drawerTrack.preview_url);
    if (!(needsPlain || needsSyncedOnly)) return;

    try {
      if (needsPlain && drawerTrack.track_id) {
        const full = await apiFetch(
          `/api/shazam/track/${encodeURIComponent(drawerTrack.track_id)}`,
          savedPin
        );
        if (Array.isArray(full.lyrics) && full.lyrics.length) drawerTrack.lyrics = full.lyrics;
        if (full.synced_lyrics) drawerTrack.synced_lyrics = full.synced_lyrics;
      }
      if (drawerTrack.lyrics.length === 0 || (!drawerTrack.synced_lyrics && drawerTrack.preview_url)) {
        const lyr = await apiFetch(
          `/api/shazam/lyrics?artist=${encodeURIComponent(drawerTrack.artist || "")}&title=${encodeURIComponent(drawerTrack.title || "")}`,
          savedPin
        );
        if (lyr.found) {
          if (Array.isArray(lyr.plain_lyrics) && lyr.plain_lyrics.length && drawerTrack.lyrics.length === 0) {
            drawerTrack.lyrics = lyr.plain_lyrics;
          }
          if (lyr.synced_lyrics && !drawerTrack.synced_lyrics) {
            drawerTrack.synced_lyrics = lyr.synced_lyrics;
            drawerKaraoke = true;
          }
        }
      }
      drawerLyricsDone = true;
      const matches = findMatchesAcrossCards(game.cards, drawerTrack.title, drawerTrack.artist, 0.62);
      upsertLibraryTrack(game, drawerTrack, matches.length);
      persist();
    } catch (err) {
      if (needsPlain) {
        drawerLyricsDone = true;
        if (err.status === 401) {
          closeModal();
          promptForPin(() => openTrackDrawer(track));
        } else {
          drawerLyricsError = err.message || "Не удалось загрузить текст.";
        }
      }
    }
  }

  async function runShazamSearch(query = searchInput) {
    const q = query.trim();
    if (!q) return;
    searchInput = q;
    searchResults = [];
    searchStatus = { type: "loading", text: "Ищу в Shazam / iTunes / базе текстов..." };
    try {
      const data = await apiFetch(
        `/api/shazam/search?q=${encodeURIComponent(q)}&mode=${encodeURIComponent(shazamSearchMode)}&limit=12`,
        savedPin
      );
      searchResults = data.results || [];
      searchStatus = searchResults.length
        ? { type: "ok", text: "" }
        : { type: "empty", text: "Ничего не найдено. Попробуйте другую фразу." };
    } catch (err) {
      if (err.status === 401) {
        promptForPin(() => runShazamSearch(q));
      } else {
        searchStatus = { type: "error", text: err.message || "Ошибка поиска." };
      }
    }
  }

  async function runShazamCharts(country = chartsCountry) {
    chartsCountry = country;
    searchResults = [];
    searchStatus = { type: "loading", text: "Загружаю топ-чарт Apple Music / Shazam..." };
    try {
      const data = await apiFetch(
        `/api/shazam/charts?country=${encodeURIComponent(country)}&limit=25`,
        savedPin
      );
      searchResults = data.results || [];
      searchStatus = searchResults.length
        ? { type: "ok", text: "" }
        : { type: "empty", text: "Чарт временно недоступен." };
    } catch (err) {
      if (err.status === 401) {
        promptForPin(() => runShazamCharts(country));
      } else {
        searchStatus = { type: "error", text: err.message || "Ошибка загрузки чарта." };
      }
    }
  }

  async function recognizeAudioFile(file) {
    showToast("Распознаю аудиофайл...");
    try {
      await recognizeBlob(file, file.name, { fromAuto: false });
      closeModal();
    } catch (err) {
      if (err.status === 401) promptForPin(null);
      else showToast(err.message || "Ошибка распознавания файла.");
    }
  }

  function resetScanModal() {
    scanReviewData = null;
    scanStep = "pick";
  }

  function openScanModal() {
    resetScanModal();
    openModal("scan");
  }

  async function handleScanFile(file) {
    scanStep = "loading";
    try {
      const data = await uploadCardPhoto(file, scanGridHint, savedPin);
      scanReviewData = data;
      scanCardName = activeCard.name;
      scanStep = "review";
    } catch (err) {
      scanStep = "pick";
      if (err.status === 401) {
        promptForPin(() => handleScanFile(file));
      } else {
        showToast(err.message || "Ошибка распознавания фото.", 4000);
      }
    }
  }

  function saveScannedCard(replaceCurrent) {
    const name = scanCardName.trim() || "Скан";
    const built = createCard(name, scanReviewData.rows, scanReviewData.cols, scanReviewData.cells);
    if (replaceCurrent) {
      activeCard.name = name;
      activeCard.rows = built.rows;
      activeCard.cols = built.cols;
      activeCard.cells = built.cells;
    } else {
      game.cards.push(built);
      game.activeCardId = built.id;
    }
    persist();
    closeModal();
    resetScanModal();
    showToast(`Карточка «${name}» сохранена (${built.rows}×${built.cols})!`);
  }

  function recheckLibrary() {
    let totalHits = 0;
    game.library.forEach((track) => {
      const m = findMatchesAcrossCards(game.cards, track.title, track.artist, 0.62);
      track.matchedCount = m.length;
      if (m.length) totalHits += m.length;
    });
    persist();
    showToast(`Проверено! Всего совпадений по карточкам: ${totalHits}`);
  }

  async function copyLibraryPlaylist() {
    if (!game.library.length) {
      showToast("История пуста.");
      return;
    }
    const text = game.library.map((t, i) => `${i + 1}. ${t.artist} — ${t.title}`).join("\n");
    try {
      await navigator.clipboard.writeText(text);
      showToast("Плейлист скопирован в буфер обмена!");
    } catch {
      showToast("Не удалось скопировать.");
    }
  }

  function clearLibrary() {
    if (!game.library.length || !window.confirm("Очистить всю историю шазамов?")) return;
    game.library = [];
    persist();
  }

  async function shareDeckLink() {
    try {
      const hash = await encodeCardsToHash(game.cards);
      const url = `${window.location.origin}${window.location.pathname}${hash}`;
      window.history.replaceState(null, "", hash);
      try {
        await navigator.clipboard.writeText(url);
        showToast("Ссылка на карточки скопирована!");
      } catch {
        showToast("Ссылка сформирована в адресной строке — скопируйте её из браузера.", 3500);
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  async function importCardsFromHash(hash) {
    if (!hash || !hash.startsWith("#cards=")) return;
    const hasNonDefault = game.cards.some((card) =>
      card.cells.some((c) => c.marked || cellHasSong(c))
    );
    try {
      const imported = await decodeCardsFromHash(hash);
      if (
        hasNonDefault &&
        !window.confirm(
          `Импортировать ${imported.cards.length} карт(ы) по ссылке? Текущие карточки будут заменены.`
        )
      ) {
        return;
      }
      game.cards = imported.cards;
      game.activeCardId = imported.cards[0].id;
      game.celebratedKeys = [];
      undoStack = [];
      shazamMatches = [];
      persist();
      window.history.replaceState(null, "", window.location.pathname);
      showToast(`Импортировано карточек: ${imported.cards.length}!`);
    } catch (err) {
      showToast(err.message);
    }
  }

  function handleVisibilityChange() {
    if (document.hidden && (recording || autoShazamActive)) stopAutoShazam();
  }

  function handlePageHide() {
    stopAutoShazam();
    if (player) player.stop();
  }

  async function init(audioEl) {
    player = new PreviewPlayer(audioEl);
    const unsub = player.onChange((ps) => {
      playerState = ps;
    });
    if (window.location.hash.startsWith("#cards=")) {
      await importCardsFromHash(window.location.hash);
    }
    try {
      const resp = await fetch("/api/config");
      if (resp.ok) {
        serverConfig = await resp.json();
        if (serverConfig.brand_name) {
          document.title = `${serverConfig.brand_name} · ЗаеБинго & Shazam`;
        }
      }
    } catch {
      // keep defaults
    }
    return () => {
      unsub();
      stopAutoShazam();
    };
  }

  async function downloadActiveCardPdf(includeMarks = false) {
    try {
      await downloadCardsPdf([activeCard], {
        includeMarks,
        brandName: serverConfig.brand_name || "Z.HARA",
        filename: `zaebingo-${activeCard.rows}x${activeCard.cols}.pdf`,
      });
      showToast("PDF-бланк сформирован!");
    } catch (err) {
      showToast(err.message || "Не удалось сформировать PDF.");
    }
  }

  async function downloadAllCardsPdf(includeMarks = false) {
    try {
      await downloadCardsPdf(game.cards, {
        includeMarks,
        brandName: serverConfig.brand_name || "Z.HARA",
        filename: "zaebingo-all-blanks.pdf",
      });
      showToast(`PDF (${game.cards.length} бланков) сформирован!`);
    } catch (err) {
      showToast(err.message || "Не удалось сформировать PDF.");
    }
  }

  async function loadPresetDeck(deckId = "preset:tickets") {
    try {
      const data = await apiFetch(`/api/decks/${encodeURIComponent(deckId)}`, savedPin);
      const imported = Array.isArray(data.cards)
        ? data.cards.map(normalizeImportedCard).filter(Boolean)
        : [];
      if (imported.length === 0) {
        showToast("В пресете нет карточек.");
        return;
      }
      game.cards = imported;
      game.activeCardId = imported[0].id;
      if (Array.isArray(data.prize_marks)) {
        game.prizeMarks = normalizePrizeMarks(data.prize_marks);
      }
      game.celebratedKeys = [];
      undoStack = [];
      shazamMatches = [];
      persist();
      closeModal();
      showToast(`Загружен комплект из БД (${imported.length} карточек)!`);
    } catch (err) {
      if (err.status === 401) {
        promptForPin(() => loadPresetDeck(deckId));
      } else {
        showToast(err.message || "Не удалось загрузить пресет из PostgreSQL.");
      }
    }
  }

  async function syncDeckToServer(deckId = "player:default") {
    try {
      await apiFetch(`/api/decks/${encodeURIComponent(deckId)}`, savedPin, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "browser",
          cards: game.cards.slice(0, 16).map((card) => ({
            name: card.name,
            rows: card.rows,
            cols: card.cols,
            songs: card.cells.map((c) => cellTextKey(c)),
            marks: card.cells.map((c) => isCellClosed(c)),
          })),
          prize_marks: game.prizeMarks,
        }),
      });
      showToast("Колода сохранена в PostgreSQL!");
    } catch (err) {
      if (err.status === 401) {
        promptForPin(() => syncDeckToServer(deckId));
      } else {
        showToast(err.message || "Не удалось сохранить колоду в PostgreSQL.");
      }
    }
  }

  return {
    get game() { return game; },
    get serverConfig() { return serverConfig; },
    get savedPin() { return savedPin; },
    get undoStack() { return undoStack; },
    get searchQuery() { return searchQuery; },
    set searchQuery(v) { searchQuery = v; },
    get editMode() { return editMode; },
    set editMode(v) { editMode = v; },
    get shazamTrack() { return shazamTrack; },
    set shazamTrack(v) { shazamTrack = v; },
    get shazamMatches() { return shazamMatches; },
    set shazamMatches(v) { shazamMatches = v; },
    get autoShazamActive() { return autoShazamActive; },
    get autoStatusText() { return autoStatusText; },
    get recording() { return recording; },
    get busy() { return busy; },
    get meterBars() { return meterBars; },
    get meterCountdown() { return meterCountdown; },
    get wakeLockActive() { return wakeLockActive; },
    get activeModal() { return activeModal; },
    get pinInput() { return pinInput; },
    set pinInput(v) { pinInput = v; },
    get pinError() { return pinError; },
    get scanStep() { return scanStep; },
    get scanGridHint() { return scanGridHint; },
    set scanGridHint(v) { scanGridHint = v; },
    get scanReviewData() { return scanReviewData; },
    get scanCardName() { return scanCardName; },
    set scanCardName(v) { scanCardName = v; },
    get editingCellCtx() { return editingCellCtx; },
    get shazamSearchMode() { return shazamSearchMode; },
    set shazamSearchMode(v) { shazamSearchMode = v; },
    get chartsCountry() { return chartsCountry; },
    set chartsCountry(v) { chartsCountry = v; },
    get searchInput() { return searchInput; },
    set searchInput(v) { searchInput = v; },
    get searchResults() { return searchResults; },
    get searchStatus() { return searchStatus; },
    get libraryFilter() { return libraryFilter; },
    set libraryFilter(v) { libraryFilter = v; },
    get libraryQuery() { return libraryQuery; },
    set libraryQuery(v) { libraryQuery = v; },
    get toastText() { return toastText; },
    get bingoOverlay() { return bingoOverlay; },
    set bingoOverlay(v) { bingoOverlay = v; },
    get drawerTrack() { return drawerTrack; },
    get drawerKaraoke() { return drawerKaraoke; },
    set drawerKaraoke(v) { drawerKaraoke = v; },
    get drawerLyricsDone() { return drawerLyricsDone; },
    get drawerLyricsError() { return drawerLyricsError; },
    get playerState() { return playerState; },
    get activeCard() { return activeCard; },
    get prizeLedger() { return prizeLedger; },
    get evalRes() { return evalRes; },
    get localMatches() { return localMatches; },
    get otherTabsHits() { return otherTabsHits; },
    get unmarkedLocal() { return unmarkedLocal; },
    get unmarkedShazam() { return unmarkedShazam; },
    get progressText() { return progressText; },
    get progressHot() { return progressHot; },
    get filteredLibrary() { return filteredLibrary; },
    showToast,
    openModal,
    closeModal,
    isFavorite,
    selectCard,
    addCard,
    toggleCellMark,
    applyBatchMark,
    undoLastMark,
    resetAllCardsMarks,
    loadDemoIntoActiveCard,
    updateCardMeta,
    applyBulkSongs,
    clearActiveCardMarks,
    importCardJson,
    deleteActiveCard,
    openCellEditor,
    saveCellEdit,
    togglePrizeSlot,
    claimPrizeForOverlay,
    setAutoMark,
    setAutoInterval,
    setWakeLock,
    promptForPin,
    ensurePinThen,
    submitPin,
    toggleFavorite,
    runSingleListen,
    startAutoShazam,
    stopAutoShazam,
    recognizeAudioFile,
    togglePreview,
    openTrackDrawer,
    runShazamSearch,
    runShazamCharts,
    resetScanModal,
    openScanModal,
    handleScanFile,
    saveScannedCard,
    recheckLibrary,
    copyLibraryPlaylist,
    clearLibrary,
    shareDeckLink,
    importCardsFromHash,
    downloadActiveCardPdf,
    downloadAllCardsPdf,
    loadPresetDeck,
    syncDeckToServer,
    handleVisibilityChange,
    handlePageHide,
    init,
  };
}
