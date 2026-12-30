import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/scanner.js", () => ({
  uploadCardPhoto: vi.fn(),
}));

vi.mock("../src/lib/pdf.js", () => ({
  downloadCardsPdf: vi.fn(),
}));

import { downloadCardsPdf } from "../src/lib/pdf.js";
import { uploadCardPhoto } from "../src/lib/scanner.js";
import { createCard } from "../src/lib/storage.js";
import { createGameStore } from "../src/lib/store.svelte.js";

function mockRecorder() {
  return {
    isRecording: false,
    recordSample: vi.fn(),
    stopEarly: vi.fn(),
    cancel: vi.fn(),
  };
}

function makeAudioEl() {
  const el = document.createElement("audio");
  let paused = true;
  Object.defineProperty(el, "paused", { get: () => paused, configurable: true });
  el.play = vi.fn(() => {
    paused = false;
    return Promise.resolve();
  });
  el.pause = vi.fn(() => {
    paused = true;
  });
  return el;
}

describe("store.svelte.js", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    window.confirm = vi.fn(() => true);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("initializes, loads config + hash cards, handles setters, card ops, marks & undo", async () => {
    vi.useFakeTimers();
    const defaultRecStore = createGameStore();
    expect(defaultRecStore.savedPin).toBe("");
    defaultRecStore.togglePreview("https://x/a.m4a");
    defaultRecStore.handlePageHide();
    const rec = mockRecorder();
    const store = createGameStore(rec);

    // Trigger activeCard fallback when activeCardId does not exist
    const prevId = store.game.activeCardId;
    store.game.activeCardId = "missing-id";
    expect(store.activeCard.id).toBe(store.game.cards[0].id);
    store.game.activeCardId = prevId;

    // Populate cells for search, shared songs, celebration, undo, reset
    const c0 = store.game.cards[0];
    c0.cells[0] = { artist: "ABBA", title: "SOS", raw: "ABBA — SOS", marked: false };
    c0.cells[9] = { artist: "Кино", title: "Перемен", raw: "Кино — Перемен", marked: true };
    c0.cells[18] = { artist: "Жуки", title: "Батарейка", raw: "Жуки — Батарейка", marked: true };
    c0.cells[27] = { artist: "Ёлка", title: "Прованс", raw: "Ёлка — Прованс", marked: true };
    const c1 = store.game.cards[1];
    c1.cells[0] = { artist: "ABBA", title: "SOS", raw: "ABBA — SOS", marked: false };

    store.searchQuery = "abba";
    store.shazamMatches = [{ cardId: c1.id, cellIndex: 0 }];
    expect(store.localMatches.length).toBe(2);
    expect(store.otherTabsHits).toEqual([["Командная 5×5", 2]]);
    store.shazamMatches = [];
    expect(store.unmarkedLocal.length).toBe(2);

    // Toggle shared song cell mark -> marks both cards + triggers win overlay + atomic undo
    store.toggleCellMark(c0.id, 0);
    expect(c0.cells[0].marked).toBe(true);
    expect(c1.cells[0].marked).toBe(true);
    expect(store.toastText).toContain("Общая песня");
    expect(store.bingoOverlay).not.toBeNull();
    expect(store.bingoOverlay.phrase).toBe("Да, детка!");
    expect(store.progressHot).toBe(true);
    expect(store.progressText).toContain("Да, детка!");
    store.claimPrizeForOverlay();
    expect(store.bingoOverlay).toBeNull();
    expect(store.game.prizeMarks[0]).toBe(true);
    store.claimPrizeForOverlay(); // null overlay no-op guard
    store.bingoOverlay = { nextSlotIndex: -1, phrase: "Нет" };
    store.claimPrizeForOverlay();
    expect(store.bingoOverlay).toBeNull();

    // Repeated check on same win is skipped; duplicate toggle returns early; blank cell rejected
    store.toggleCellMark(c0.id, 0, true);
    store.toggleCellMark("missing-card", 0);
    store.toggleCellMark(c0.id, 1); // blank cell
    expect(c0.cells[1].marked).toBe(false);
    expect(store.toastText).toContain("Пустая клетка");
    c0.cells[1].marked = true; // stale mark on empty cell gets cleared
    store.toggleCellMark(c0.id, 1);
    expect(c0.cells[1].marked).toBe(false);

    // Undo atomic shared batch unmarks both c0 and c1
    store.undoLastMark();
    expect(c0.cells[0].marked).toBe(false);
    expect(c1.cells[0].marked).toBe(false);
    expect(store.progressText).toContain("1 до «Да, детка!»");
    store.undoLastMark(); // empty undoStack no-op

    // Unmarking a single marked cell only unmarks that cell + celebrates title-only row
    c0.cells[2] = { artist: "", title: "Solo Song", raw: "Solo Song", marked: true };
    store.toggleCellMark(c0.id, 2, false);
    expect(c0.cells[2].marked).toBe(false);
    c0.cells[2].marked = true;

    for (let i = 0; i < 9; i++) {
      c0.cells[i] = { artist: "", title: `Track ${i}`, raw: `Track ${i}`, marked: true };
    }
    c0.cells[0].marked = false;
    c0.cells[9] = { artist: "", title: "ColA2", raw: "ColA2", marked: true };
    c0.cells[18] = { artist: "", title: "ColA3", raw: "ColA3", marked: true };
    c0.cells[27] = { artist: "", title: "ColA4", raw: "ColA4", marked: true };
    store.game.celebratedKeys = [];
    store.toggleCellMark(c0.id, 0, true);
    expect(store.bingoOverlay.extraWins.length).toBeGreaterThanOrEqual(1);
    store.bingoOverlay = null;

    // Prize slots toggle, out-of-range guard, and all-exhausted state
    store.togglePrizeSlot(-1);
    store.togglePrizeSlot(99);
    for (let p = 0; p < 10; p++) {
      store.game.prizeMarks[p] = true;
    }
    expect(store.progressText).toContain("Призы за этот бланк разыграны");
    store.togglePrizeSlot(0); // unclaim prize -> re-evaluates & re-celebrates if new
    expect(store.game.prizeMarks[0]).toBe(false);
    store.bingoOverlay = null;

    // Undo stack cap > 50 (alternating true/false on cell 0) and batch mark multi-item undo
    for (let i = 0; i < 54; i++) {
      store.toggleCellMark(c0.id, 0, i % 2 === 0);
    }
    store.undoStack.length = 0;
    store.applyBatchMark([]);
    c0.cells[5] = { artist: "X", title: "Y", raw: "Y", marked: false };
    c1.cells[5] = { artist: "X", title: "Y", raw: "Y", marked: false };
    store.applyBatchMark([
      { cardId: c0.id, cellIndex: 5 },
      { cardId: c0.id, cellIndex: 5 }, // duplicate
      { cardId: c0.id, cellIndex: 10 }, // blank cell skip
      { cardId: c1.id, cellIndex: 5 },
    ]);
    expect(store.toastText).toContain("Отмечено");
    store.undoLastMark(); // multi-item undo (>1 entries)
    for (let k = 0; k < 52; k++) {
      c0.cells[12] = { artist: "A", title: "Z", raw: "A — Z", marked: false };
      store.applyBatchMark([{ cardId: c0.id, cellIndex: 12 }]);
    }
    store.undoLastMark(); // single-item batch undo after >50 cap

    // Reset all cards: confirm false vs true (resets marks & all 13 prizes)
    window.confirm = vi.fn(() => false);
    store.resetAllCardsMarks();
    window.confirm = vi.fn(() => true);
    store.resetAllCardsMarks();
    expect(c0.cells[5].marked).toBe(false);
    expect(store.prizeLedger.totalRemaining).toBe(13);

    // Toast timer fires
    store.showToast("Hi", 100);
    vi.advanceTimersByTime(150);
    expect(store.toastText).toBe("");

    // Select & add cards, edit cell
    store.addCard();
    expect(store.game.cards.length).toBe(3);
    store.selectCard(c0.id);
    store.openCellEditor(c0.id, 4);
    store.saveCellEdit("Track", "", true);
    store.openCellEditor(c0.id, 6);
    store.saveCellEdit("Track", "Art", false);

    // Demo, meta, bulk, clear marks, import JSON, delete card
    store.openModal("card-settings");
    store.loadDemoIntoActiveCard();
    store.loadDemoIntoActiveCard(); // without card-settings modal open
    store.updateCardMeta("", 1, 10); // keeps old name on empty, clamps dim
    store.applyBulkSongs("Updated", 4, 9, "   ");
    store.applyBulkSongs("TooBig", 2, 2, "1\n2\n3\n4\n5");
    store.applyBulkSongs("Updated", 4, 9, "A — B\nSolo");
    store.game.celebratedKeys = [`${store.activeCard.id}:old`, "other:keep"];
    store.clearActiveCardMarks();
    expect(store.game.celebratedKeys).toEqual(["other:keep"]);

    store.importCardJson("bad-json");
    store.importCardJson("null");
    store.importCardJson(JSON.stringify({ rows: "bad", cols: "bad", cells: [{ title: "X" }] }));
    store.importCardJson(JSON.stringify({ name: "Named", rows: 5, cols: 5, cells: [{ title: "Y" }] }));

    window.confirm = vi.fn(() => false);
    store.deleteActiveCard();
    window.confirm = vi.fn(() => true);
    store.deleteActiveCard();
    while (store.game.cards.length > 1) store.deleteActiveCard();
    store.deleteActiveCard(); // last card guard

    // Setters + getters
    store.editMode = true;
    expect(store.editMode).toBe(true);
    store.shazamTrack = { title: "X", artist: "Y" };
    store.shazamMatches = [];
    expect(store.unmarkedShazam).toEqual([]);
    store.pinInput = "11";
    expect(store.pinInput).toBe("11");
    store.scanGridHint = "5x5";
    expect(store.scanGridHint).toBe("5x5");
    store.scanCardName = "Card";
    expect(store.scanCardName).toBe("Card");
    store.shazamSearchMode = "lyrics";
    expect(store.shazamSearchMode).toBe("lyrics");
    store.chartsCountry = "ru";
    expect(store.chartsCountry).toBe("ru");
    store.searchInput = "q";
    expect(store.searchInput).toBe("q");
    store.libraryFilter = "fav";
    store.libraryQuery = "missing";
    expect(store.filteredLibrary).toEqual([]);
    store.libraryFilter = "all";
    store.libraryQuery = "";
    store.setAutoMark(true);
    store.setAutoInterval("invalid");
    store.setAutoInterval("15");
    store.selectCard(store.game.cards[0].id);

    // Team card preserves simultaneous cross + full
    const teamCard = createCard("Team", 5, 5);
    store.game.cards.push(teamCard);
    store.selectCard(teamCard.id);

    // Hash init & fetch config success / failure
    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ brand_name: "LIVE", db_enabled: true, pin_required: true }),
    });
    const audioEl = makeAudioEl();
    const cleanup = await store.init(audioEl);
    expect(document.title).toContain("LIVE");
    cleanup();

    globalThis.fetch = vi.fn().mockRejectedValueOnce(new Error("offline"));
    const cleanup2 = await store.init(audioEl);
    cleanup2();

    globalThis.fetch = vi.fn().mockResolvedValueOnce({ ok: false });
    const cleanup3 = await store.init(audioEl);
    cleanup3();

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ brand_name: "" }),
    });
    const cleanup4 = await store.init(audioEl);
    cleanup4();
  });

  it("handles PIN flow, Share hash, WakeLock, PDF export, PostgreSQL decks, Scan, Search, Charts, TrackDrawer, Library, and Shazam", async () => {
    vi.useFakeTimers();
    const rec = mockRecorder();
    const store = createGameStore(rec);
    const audioEl = makeAudioEl();
    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ brand_name: "Z", db_enabled: true, pin_required: true }),
    });
    const cleanup = await store.init(audioEl);

    // Share link & Hash import
    await store.shareDeckLink();
    const savedHash = window.location.hash;
    expect(savedHash.startsWith("#cards=")).toBe(true);
    navigator.clipboard.writeText.mockRejectedValueOnce(new Error("no clip"));
    await store.shareDeckLink();

    // Corrupt share fails
    const prevCards = store.game.cards;
    store.game.cards = [];
    await store.shareDeckLink();
    expect(store.toastText).toContain("Нет карточек");
    store.game.cards = prevCards;

    await store.importCardsFromHash("");
    window.confirm = vi.fn(() => false);
    store.game.cards[0].cells[0].title = "Filled";
    await store.importCardsFromHash(savedHash);
    window.confirm = vi.fn(() => true);
    await store.importCardsFromHash(savedHash);
    await store.importCardsFromHash("#cards=bad");
    // Hash import with invalid goal fallback check
    window.history.replaceState(null, "", savedHash);
    globalThis.fetch = vi.fn().mockResolvedValueOnce({ ok: false });
    const cleanupHash = await store.init(audioEl);
    cleanupHash();

    // PIN flow
    const afterPin = vi.fn();
    store.ensurePinThen(afterPin);
    expect(store.activeModal).toBe("pin");

    globalThis.fetch = vi.fn().mockRejectedValueOnce(new Error("net"));
    await store.submitPin();
    expect(store.pinError).toContain("Ошибка сети");

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      json: async () => {
        throw new Error("no json");
      },
    });
    store.pinInput = "0000";
    await store.submitPin();
    expect(store.pinError).toBe("Неверный PIN-код.");

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      json: async () => ({ detail: "Locked" }),
    });
    await store.submitPin();
    expect(store.pinError).toBe("Locked");

    globalThis.fetch = vi.fn().mockResolvedValueOnce({ ok: true });
    store.pinInput = " 1234 ";
    await store.submitPin();
    expect(afterPin).toHaveBeenCalled();

    store.promptForPin(null);
    globalThis.fetch = vi.fn().mockResolvedValueOnce({ ok: true });
    await store.submitPin();

    // ensurePinThen passes immediately when savedPin set
    const directFn = vi.fn();
    store.ensurePinThen(directFn);
    expect(directFn).toHaveBeenCalled();

    // WakeLock branches
    delete navigator.wakeLock;
    await store.setWakeLock(true);
    let releaseHandler;
    const sentinel = {
      release: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn((_ev, fn) => {
        releaseHandler = fn;
      }),
    };
    Object.defineProperty(navigator, "wakeLock", {
      value: { request: vi.fn().mockResolvedValue(sentinel) },
      configurable: true,
    });
    await store.setWakeLock(true);
    expect(store.wakeLockActive).toBe(true);
    releaseHandler();
    expect(store.wakeLockActive).toBe(false);
    await store.setWakeLock(true);
    expect(store.wakeLockActive).toBe(true);
    await store.setWakeLock(false); // clean release success
    await store.setWakeLock(true);
    sentinel.release.mockRejectedValueOnce(new Error("rel fail"));
    await store.setWakeLock(false); // release rejects
    await store.setWakeLock(false); // no sentinel
    navigator.wakeLock.request.mockRejectedValueOnce(new Error("denied"));
    await store.setWakeLock(true);
    expect(store.wakeLockActive).toBe(false);

    // PDF download success & errors (with both brand_name set and empty)
    downloadCardsPdf.mockResolvedValue(new Uint8Array([1, 2]));
    await store.downloadActiveCardPdf(true);
    await store.downloadAllCardsPdf();
    store.serverConfig.brand_name = "";
    await store.downloadActiveCardPdf(false);
    await store.downloadAllCardsPdf(false);
    store.serverConfig.brand_name = "Z";
    downloadCardsPdf.mockRejectedValueOnce(new Error("pdf fail"));
    await store.downloadActiveCardPdf();
    downloadCardsPdf.mockRejectedValueOnce(new Error(""));
    await store.downloadAllCardsPdf(true);
    expect(store.toastText).toContain("Не удалось");

    // PostgreSQL loadPresetDeck & syncDeckToServer
    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        cards: [{ name: "DB", rows: 4, cols: 9, songs: ["ABBA — SOS"] }],
        prize_marks: [true, false],
      }),
    });
    await store.loadPresetDeck();
    expect(store.game.cards[0].name).toBe("DB");
    expect(store.game.prizeMarks[0]).toBe(true);

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ cards: {} }),
    });
    await store.loadPresetDeck("preset:notarray");
    expect(store.toastText).toContain("нет карточек");

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ cards: [{ name: "DB2", rows: 4, cols: 9, songs: ["X"] }] }),
    });
    await store.loadPresetDeck("preset:noprizes");

    globalThis.fetch = vi.fn().mockResolvedValueOnce({ status: 401, ok: false });
    await store.loadPresetDeck();
    expect(store.activeModal).toBe("pin");
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ cards: [{ name: "Retry", rows: 4, cols: 9, songs: ["X"] }] }) });
    await store.submitPin();
    await vi.waitFor(() => expect(store.game.cards[0].name).toBe("Retry"));

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      status: 503,
      ok: false,
      json: async () => ({ detail: "DB off" }),
    });
    await store.loadPresetDeck();
    expect(store.toastText).toBe("DB off");

    globalThis.fetch = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) });
    await store.syncDeckToServer();
    expect(store.toastText).toContain("сохранена");

    globalThis.fetch = vi.fn().mockResolvedValueOnce({ status: 401, ok: false });
    await store.syncDeckToServer();
    expect(store.activeModal).toBe("pin");
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) });
    await store.submitPin();
    await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(2));

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      status: 500,
      ok: false,
      json: async () => ({ detail: "" }),
    });
    await store.syncDeckToServer();

    // Cover fallback toast messages when empty error thrown
    downloadCardsPdf.mockRejectedValueOnce({});
    await store.downloadActiveCardPdf();
    globalThis.fetch = vi.fn().mockRejectedValueOnce({});
    await store.loadPresetDeck();
    globalThis.fetch = vi.fn().mockRejectedValueOnce({});
    await store.syncDeckToServer();

    // Scan Modal flows
    store.openScanModal();
    uploadCardPhoto.mockResolvedValueOnce({
      rows: 2,
      cols: 2,
      cells: [{ title: "T1", artist: "A1" }],
    });
    await store.handleScanFile(new Blob(["pic"]));
    store.scanCardName = "   ";
    store.saveScannedCard(true);
    uploadCardPhoto.mockResolvedValueOnce({
      rows: 2,
      cols: 2,
      cells: [{ title: "T2", artist: "A2" }],
    });
    await store.handleScanFile(new Blob(["pic"]));
    store.scanCardName = "NewScan";
    store.saveScannedCard(false);

    uploadCardPhoto.mockRejectedValueOnce(Object.assign(new Error("pin"), { status: 401 }));
    await store.handleScanFile(new Blob(["pic"]));
    uploadCardPhoto.mockResolvedValueOnce({ rows: 2, cols: 2, cells: [] });
    globalThis.fetch = vi.fn().mockResolvedValueOnce({ ok: true });
    await store.submitPin();
    await vi.waitFor(() => expect(store.scanStep).toBe("review"));
    uploadCardPhoto.mockRejectedValueOnce(new Error(""));
    await store.handleScanFile(new Blob(["pic"]));

    // Search & Charts & Audio File
    await store.runShazamSearch("   ");
    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ results: [{ title: "T", artist: "A" }] }),
    });
    await store.runShazamSearch("abba");
    expect(store.searchResults.length).toBe(1);

    globalThis.fetch = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({}) });
    await store.runShazamSearch("none");
    expect(store.searchStatus.type).toBe("empty");

    globalThis.fetch = vi.fn().mockResolvedValueOnce({ status: 401, ok: false });
    await store.runShazamSearch("auth");
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ results: [] }) });
    await store.submitPin();
    await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    await Promise.resolve();
    globalThis.fetch = vi.fn().mockRejectedValueOnce({});
    await store.runShazamSearch("err");
    expect(store.searchStatus.type).toBe("error");

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ results: [{ title: "Hit" }] }),
    });
    await store.runShazamCharts();
    globalThis.fetch = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({}) });
    await store.runShazamCharts("us");
    globalThis.fetch = vi.fn().mockResolvedValueOnce({ status: 401, ok: false });
    await store.runShazamCharts("gb");
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ results: [] }) });
    await store.submitPin();
    await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    await Promise.resolve();
    globalThis.fetch = vi.fn().mockRejectedValueOnce({});
    await store.runShazamCharts("ee");

    // Track Drawer & Lyrics & Preview & Library
    const trk = { artist: "ABBA", title: "SOS", track_id: "77", preview_url: "https://a.m4a", lyrics: [] };
    store.toggleFavorite(trk);
    store.toggleFavorite(trk);

    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ lyrics: ["L1"], synced_lyrics: "[00:01] L1" }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ found: true, plain_lyrics: ["L1"], synced_lyrics: "[00:02] L2" }) });
    await store.openTrackDrawer({ artist: "ABBA", title: "SOS", track_id: "77", lyrics: [] });
    expect(store.drawerLyricsDone).toBe(true);

    // Track already has lyrics + preview without synced -> needsSyncedOnly true
    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ found: true, plain_lyrics: ["P"], synced_lyrics: "[00:01] S" }),
    });
    await store.openTrackDrawer({ artist: "ABBA", title: "SOS", preview_url: "https://p.m4a", lyrics: ["Line1"] });

    // Early return when plain + synced already cached
    await store.openTrackDrawer({ artist: "A", title: "B", preview_url: "https://p", lyrics: ["L"], synced_lyrics: "[00:01] L" });

    // Fallback when lyrics API returns not found
    globalThis.fetch = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ found: false }) });
    await store.openTrackDrawer({ artist: "Q", title: "W", lyrics: [] });

    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ lyrics: [], synced_lyrics: "" }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ found: false }) });
    await store.openTrackDrawer({ artist: "ABBA", title: "NoLyr", track_id: "78", lyrics: [] });

    // Track drawer 401 (with pin retry callback) and generic error on needsPlain=true vs needsPlain=false
    globalThis.fetch = vi.fn().mockResolvedValueOnce({ status: 401, ok: false });
    await store.openTrackDrawer({ artist: "Q", title: "W", track_id: "1", lyrics: [] });
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ lyrics: ["L"] }) });
    await store.submitPin();
    await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    await Promise.resolve();
    globalThis.fetch = vi.fn().mockRejectedValueOnce({});
    await store.openTrackDrawer({ artist: "Q", title: "W", lyrics: [] });
    expect(store.drawerLyricsError).toBe("Не удалось загрузить текст.");

    globalThis.fetch = vi.fn().mockRejectedValueOnce(new Error("silent"));
    await store.openTrackDrawer({ artist: "Q", title: "W", preview_url: "p", lyrics: ["ok"] });

    // Open track drawer without lyrics prop, artist, or title
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ found: false }) });
    await store.openTrackDrawer({ title: "NoLyricsProp" });
    await store.openTrackDrawer({ artist: "OnlyArtist" });

    store.togglePreview("https://p.m4a");
    store.game.cards[0].cells[0] = { artist: "ABBA", title: "SOS", raw: "ABBA — SOS", marked: false };
    store.game.library.push(
      { artist: "ABBA", title: "SOS", favorite: false },
      { artist: "NoMatch", title: "Track", favorite: false },
      { favorite: false }
    );
    store.recheckLibrary();
    await store.copyLibraryPlaylist();
    navigator.clipboard.writeText.mockRejectedValueOnce(new Error("denied"));
    await store.copyLibraryPlaylist();

    store.clearLibrary();
    await store.copyLibraryPlaylist(); // empty
    store.clearLibrary(); // empty

    // Library fav + query filters with items
    store.game.library = [
      { artist: "ABBA", title: "Dancing", favorite: true },
      { artist: "Кино", title: "Звезда", favorite: false },
      { favorite: true },
    ];
    store.libraryFilter = "fav";
    store.libraryQuery = "abba";
    expect(store.filteredLibrary.length).toBe(1);

    // Recognize Audio File (real File so FormData accepts Blob)
    const audioFile = new File(["aud"], "clip.mp3", { type: "audio/mpeg" });
    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ matched: true, track: { artist: "ABBA", title: "SOS" } }),
    });
    await store.recognizeAudioFile(audioFile);
    globalThis.fetch = vi.fn().mockResolvedValueOnce({ status: 401, ok: false });
    await store.recognizeAudioFile(audioFile);
    globalThis.fetch = vi.fn().mockRejectedValueOnce({});
    await store.recognizeAudioFile(audioFile);

    // Audio Listen + Auto Shazam + visibility + pagehide
    store.game.cards[0].cells[0] = { artist: "ABBA", title: "SOS", raw: "ABBA — SOS", marked: false };
    store.selectCard(store.game.cards[0].id);

    rec.recordSample.mockImplementation(async ({ onLevel, onTick }) => {
      onLevel([0.2, 0.8]);
      onTick(3);
      return { blob: new Blob(["x".repeat(600)]), filename: "a.webm", hadSignal: true };
    });

    // Matched + autoMark on active card + duplicate auto dedupe + other card toast + unmatched auto toast
    store.setAutoMark(true);
    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ matched: true, track: { artist: "ABBA", title: "SOS" } }),
    });
    await store.runSingleListen();
    expect(store.game.cards[0].cells[0].marked).toBe(true);

    // Duplicate same track with fromAuto=true + already-marked autoMark (0 new) + low-score autoMark + unmatched manual
    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ matched: true, track: { artist: "ABBA", title: "SOS" } }),
    });
    await store.runSingleListen({ fromAuto: true });

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ matched: true, track: { artist: "ABBA", title: "SOS" } }),
    });
    await store.runSingleListen({ fromAuto: false });

    store.game.cards[0].cells[2] = { artist: "Other", title: "Dancing Queen", raw: "Other — Dancing Queen", marked: false };
    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ matched: true, track: { artist: "ABBA", title: "Dancing Queen" } }),
    });
    await store.runSingleListen({ fromAuto: false });
    expect(store.shazamMatches.length).toBeGreaterThan(0);
    expect(store.shazamMatches[0].score).toBeGreaterThanOrEqual(0.62);
    expect(store.shazamMatches[0].score).toBeLessThan(0.8);
    expect(store.game.cards[0].cells[2].marked).toBe(false);

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ matched: true, track: { artist: "NoHit", title: "ZZZZ" } }),
    });
    await store.runSingleListen({ fromAuto: false });

    // AutoMark false on active card, another card, and no matches
    store.setAutoMark(false);
    store.game.cards[0].cells[0].marked = false;
    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ matched: true, track: { artist: "ABBA", title: "SOS" } }),
    });
    await store.runSingleListen();
    expect(store.toastText).toContain("Найдено:");

    const other = createCard("Другая", 4, 9);
    other.cells[0] = { artist: "A-ha", title: "Take On Me", raw: "A-ha — Take On Me", marked: false };
    store.game.cards.push(other);
    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ matched: true, track: { artist: "A-ha", title: "Take On Me" } }),
    });
    await store.runSingleListen();
    expect(store.toastText).toContain("Другая");

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ matched: true, track: { artist: "Unknown", title: "Z" } }),
    });
    await store.runSingleListen({ fromAuto: true });

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ matched: false }),
    });
    await store.runSingleListen();

    // Small sample / silent / stop early / errors during listen
    rec.recordSample.mockResolvedValueOnce({ blob: new Blob(["x"]), filename: "s.webm", hadSignal: true });
    await store.runSingleListen();

    rec.recordSample.mockResolvedValueOnce({ blob: new Blob(["x".repeat(600)]), filename: "s.webm", hadSignal: false });
    await store.runSingleListen();

    rec.recordSample.mockResolvedValueOnce({ blob: new Blob(["x".repeat(600)]), filename: "s.webm", hadSignal: false });
    await store.runSingleListen({ fromAuto: true });

    rec.recordSample.mockRejectedValueOnce(Object.assign(new Error("pin"), { status: 401 }));
    await store.runSingleListen();
    rec.recordSample.mockResolvedValueOnce({ blob: new Blob(["x"]), filename: "s.webm", hadSignal: false });
    globalThis.fetch = vi.fn().mockResolvedValueOnce({ ok: true });
    await store.submitPin();
    await vi.waitFor(() => expect(store.recording).toBe(false));
    await Promise.resolve();

    rec.recordSample.mockRejectedValueOnce({});
    await store.runSingleListen();

    rec.recordSample.mockRejectedValueOnce({});
    await store.runSingleListen({ fromAuto: true });

    rec.isRecording = true;
    await store.runSingleListen();
    expect(rec.stopEarly).toHaveBeenCalled();

    // startAutoShazam hitting 401 -> stops before scheduleNextAutoCycle runs
    rec.isRecording = false;
    rec.recordSample.mockRejectedValueOnce(Object.assign(new Error("pin"), { status: 401 }));
    await store.startAutoShazam();

    // startAutoShazam -> timer cycle -> visibility hidden (with false & true + active recording) -> pagehide
    rec.isRecording = false;
    rec.recordSample.mockResolvedValue({ blob: new Blob(["x".repeat(600)]), filename: "s.webm", hadSignal: true });
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ matched: false }) });
    await store.startAutoShazam();
    await store.startAutoShazam(); // second call no-op
    vi.advanceTimersByTime(10000);
    await Promise.resolve();
    await Promise.resolve();

    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    store.handleVisibilityChange(); // hidden === false branch
    rec.isRecording = true;
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    store.handleVisibilityChange(); // cancels active recording + clears auto
    rec.isRecording = false;
    store.handleVisibilityChange(); // when not active/recording
    await store.startAutoShazam();
    store.handlePageHide();
    cleanup();
  });
});
