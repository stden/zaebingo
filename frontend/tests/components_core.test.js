import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/App.svelte";
import BingoGrid from "../src/components/BingoGrid.svelte";
import BingoOverlay from "../src/components/BingoOverlay.svelte";
import PinModal from "../src/components/PinModal.svelte";
import PrizePanel from "../src/components/PrizePanel.svelte";
import RulesModal from "../src/components/RulesModal.svelte";
import ShazamBanner from "../src/components/ShazamBanner.svelte";
import { createCard } from "../src/lib/storage.js";
import { createGameStore } from "../src/lib/store.svelte.js";

function makeStore(recorderOverrides = {}) {
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ brand_name: "Z.HARA", db_enabled: true, pin_required: true }),
  });
  return createGameStore({
    isRecording: false,
    recordSample: vi.fn(),
    stopEarly: vi.fn(),
    cancel: vi.fn(),
    ...recorderOverrides,
  });
}

describe("main.js, App.svelte, and core components", () => {
  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = "";
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.restoreAllMocks();
  });

  it("mounts main.js entry cleanly into #app", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ brand_name: "", db_enabled: false, pin_required: false }),
    });
    const host = document.createElement("div");
    host.id = "app";
    document.body.appendChild(host);
    const mod = await import("../src/main.js");
    expect(mod.default).toBeTruthy();
    await unmount(mod.app);
  });

  it("renders App.svelte top bar, tabs, search, shazam footer, toast, and all modals", async () => {
    vi.useFakeTimers();
    const rec = {
      isRecording: false,
      recordSample: vi.fn(),
      stopEarly: vi.fn(),
      cancel: vi.fn(),
    };
    const store = makeStore(rec);
    store.serverConfig.brand_name = "";
    store.serverConfig.pin_required = false;
    store.downloadActiveCardPdf = vi.fn();

    const origInit = store.init;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ brand_name: "", db_enabled: true, pin_required: false }),
    });
    let initResolve;
    store.init = vi.fn(
      (el) =>
        new Promise((res) => {
          initResolve = res;
          origInit(el);
        })
    );

    const view = render(App, { props: { store } });
    initResolve(() => {});
    await Promise.resolve();

    // Unmount cleanup before init resolves branch
    const slowStore = makeStore();
    let resSlow;
    slowStore.init = vi.fn(() => new Promise((r) => { resSlow = r; }));
    const slowView = render(App, { props: { store: slowStore } });
    slowView.unmount();
    const slowCleanup = vi.fn();
    resSlow(slowCleanup);
    await Promise.resolve();
    expect(slowCleanup).toHaveBeenCalled();

    // Quick header buttons
    await fireEvent.click(view.getByTitle("Скачать PDF-бланк"));
    expect(store.downloadActiveCardPdf).toHaveBeenCalledWith(false);

    await fireEvent.click(view.getByText("Правка").closest("button"));
    expect(store.editMode).toBe(true);

    await fireEvent.click(view.getByText("Скан").closest("button"));
    expect(store.activeModal).toBe("scan");
    store.closeModal();

    await fireEvent.click(view.getByText("Поиск").closest("button"));
    expect(store.activeModal).toBe("shazam-search");
    store.closeModal();

    await fireEvent.click(view.getByText("Карточка").closest("button"));
    expect(store.activeModal).toBe("card-settings");
    store.closeModal();

    await fireEvent.click(view.getByText("Правила").closest("button"));
    flushSync();
    expect(store.activeModal).toBe("rules");
    await fireEvent.click(view.getByLabelText("Закрыть"));
    expect(store.activeModal).toBeNull();

    await fireEvent.click(view.container.querySelector(".pill-count").closest("button"));
    expect(store.activeModal).toBe("library");
    store.closeModal();

    await fireEvent.click(view.container.querySelector(".goal-pill"));
    expect(store.activeModal).toBe("goal");
    store.closeModal();

    await fireEvent.click(view.container.querySelector(".status-progress"));
    expect(store.activeModal).toBe("closest");
    store.closeModal();

    // Tabs + badge + add + undo
    store.game.cards[0].cells[0] = { artist: "ABBA", title: "SOS", raw: "ABBA — SOS", marked: false };
    store.game.cards[1].cells[0] = { artist: "Queen", title: "One", raw: "Queen — One", marked: false };
    store.toggleCellMark(store.game.cards[0].id, 0, true);
    const tabs = view.getAllByRole("tab");
    await fireEvent.click(tabs[1]);
    expect(store.activeCard.id).toBe(store.game.cards[1].id);
    await fireEvent.click(view.getByLabelText("Добавить карточку"));
    await fireEvent.click(view.container.querySelector(".undo-btn"));
    store.selectCard(store.game.cards[0].id);
    flushSync();

    // Search input, Shazam button (empty + query), clear search, batch mark
    const searchInput = view.getByPlaceholderText("Быстрый поиск по вашим карточкам...");
    await fireEvent.click(view.container.querySelector(".search-shazam-btn"));
    store.closeModal();

    store.game.cards[1].cells[0] = { artist: "ABBA", title: "SOS", raw: "ABBA — SOS", marked: false };
    await fireEvent.input(searchInput, { target: { value: "ABBA" } });
    flushSync();
    expect(view.container.querySelector(".tab-badge")).toBeTruthy();

    await fireEvent.click(view.getByText(/Отметить найденные/));
    store.game.cards[0].cells[0].marked = false;
    await fireEvent.input(searchInput, { target: { value: "ABBA" } });
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ results: [] }) });
    await fireEvent.click(view.container.querySelector(".search-shazam-btn"));
    await Promise.resolve();
    store.closeModal();

    await fireEvent.click(view.getByLabelText("Очистить поиск"));
    expect(store.searchQuery).toBe("");

    // Shazam recording -> busy -> finished + Auto toggle + Toast
    let recResolve;
    rec.recordSample.mockImplementation(() => new Promise((r) => { recResolve = r; }));
    await fireEvent.click(view.container.querySelector(".shazam-btn"));
    flushSync();
    expect(view.container.querySelector(".meter-bar-row")).toBeTruthy();
    expect(view.getByText(/Стоп запись/)).toBeTruthy();

    let recFetchResolve;
    globalThis.fetch = vi.fn().mockImplementation(() => new Promise((r) => { recFetchResolve = r; }));
    recResolve({ blob: new Blob(["x".repeat(600)]), filename: "a.webm", hadSignal: true });
    await Promise.resolve();
    await Promise.resolve();
    flushSync();
    expect(view.getByText(/Распознаю/)).toBeTruthy();

    recFetchResolve({ ok: true, json: async () => ({ matched: false }) });
    await Promise.resolve();
    await Promise.resolve();

    // Auto Shazam start + banner Стоп + toggle off
    rec.recordSample.mockResolvedValue({ blob: new Blob(["x"]), filename: "a.webm", hadSignal: true });
    await fireEvent.click(view.container.querySelector(".auto-btn"));
    await Promise.resolve();
    flushSync();
    expect(view.getByText("Авто ON")).toBeTruthy();
    await fireEvent.click(view.getByText("Стоп"));
    flushSync();

    await fireEvent.click(view.container.querySelector(".auto-btn"));
    await Promise.resolve();
    flushSync();
    await fireEvent.click(view.container.querySelector(".auto-btn"));
    flushSync();

    store.showToast("Готово");
    flushSync();
    expect(view.getByRole("status").textContent).toBe("Готово");

    // Cell, Pin, and Track modal branches inside App.svelte
    store.openCellEditor(store.activeCard.id, 0);
    flushSync();
    store.openModal("pin");
    flushSync();
    store.openModal("unknown");
    flushSync();
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pagehide"));
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ found: false }) });
    await store.openTrackDrawer({ title: "S", artist: "A", lyrics: ["L"] });
    flushSync();
    store.closeModal();
  });

  it("renders PrizePanel ready, exhausted, prize-slot toggle, and quick hot chip states", async () => {
    const pStore = makeStore();
    const pCard = pStore.game.cards[0];
    pCard.cells[0] = { artist: "A", title: "1", raw: "A — 1", marked: true };
    pCard.cells[9] = { artist: "B", title: "2", raw: "B — 2", marked: true };
    pCard.cells[18] = { artist: "C", title: "3", raw: "C — 3", marked: true };
    pCard.cells[27] = { artist: "D", title: "4", raw: "D — 4", marked: false };

    const panelView = render(PrizePanel, { props: { store: pStore } });
    await fireEvent.click(panelView.getByText(/Все 13 призов/));
    expect(pStore.activeModal).toBe("goal");
    await fireEvent.click(panelView.container.querySelector(".quick-next-chip"));
    expect(pCard.cells[27].marked).toBe(true);
    pStore.bingoOverlay = null;
    await fireEvent.click(panelView.container.querySelector(".prize-slot-btn"));
    expect(pStore.game.prizeMarks[0]).toBe(true);
    for (let i = 0; i < 10; i++) pStore.game.prizeMarks[i] = true;
    flushSync();
    expect(panelView.getByText("Призы за бланк разыграны")).toBeTruthy();
  });

  it("renders BingoGrid across 4x9, 5x5, 3x3, hot, winning, search, shazam, and edit modes", async () => {
    const store = makeStore();
    const card49 = store.game.cards[0];
    card49.cells[0] = { artist: "ABBA", title: "SOS", raw: "ABBA — SOS", marked: true };
    card49.cells[9] = { artist: "", title: "Solo", raw: "Solo", marked: true };
    card49.cells[18] = { artist: "", title: "Third", raw: "Third", marked: true };
    card49.cells[27] = { artist: "", title: "Fourth", raw: "Fourth", marked: false };
    card49.cells[1] = { artist: "", title: "", raw: "", marked: false };
    store.selectCard(card49.id);
    store.searchQuery = "SOS";
    store.shazamMatches = [{ cardId: card49.id, cellIndex: 0 }];

    const view = render(BingoGrid, { props: { store } });
    const btns = view.container.querySelectorAll("button.cell");
    expect(btns[12].classList.contains("official-zone")).toBe(true);
    expect(btns[27].classList.contains("hot")).toBe(true);
    await fireEvent.click(btns[27]);
    flushSync();
    expect(btns[0].classList.contains("winning")).toBe(true);

    store.editMode = true;
    flushSync();
    await fireEvent.click(btns[2]);
    expect(store.activeModal).toBe("cell");

    store.selectCard(store.game.cards[1].id);
    flushSync();
    expect(view.container.querySelectorAll("button.cell")[0].classList.contains("official-zone")).toBe(true);

    const card33 = createCard("Custom 3x3", 3, 3);
    store.game.cards.push(card33);
    store.selectCard(card33.id);
    flushSync();
    expect(view.container.querySelectorAll("button.official-zone").length).toBe(0);
  });

  it("renders ShazamBanner, BingoOverlay, PinModal, and RulesModal completely", async () => {
    const store = makeStore();

    const banner = render(ShazamBanner, { props: { store } });
    expect(banner.container.querySelector(".shazam-banner")).toBeNull();

    store.shazamTrack = { title: "TrackOnly" };
    store.shazamMatches = [];
    flushSync();
    expect(banner.getByText(/пока не найдено/)).toBeTruthy();

    const c0 = store.game.cards[0];
    c0.cells[0] = { artist: "ABBA", title: "SOS", raw: "ABBA — SOS", marked: false };
    c0.cells[1] = { artist: "ABBA", title: "SOS", raw: "ABBA — SOS", marked: true };
    store.shazamTrack = { title: "SOS", artist: "ABBA", cover_url: "https://img/a.jpg" };
    store.shazamMatches = [
      { cardId: c0.id, cardName: c0.name, cellIndex: 0, coord: "A1" },
      { cardId: c0.id, cardName: c0.name, cellIndex: 1, coord: "B1" },
    ];
    flushSync();

    store.openTrackDrawer = vi.fn();
    await fireEvent.click(banner.getByText("Подробнее"));
    await fireEvent.click(banner.getByText("Текст"));
    await fireEvent.click(banner.getByText(/В избранное/));
    flushSync();
    expect(banner.getByText(/В избранном/)).toBeTruthy();
    await fireEvent.click(banner.getByText(/A1/));
    flushSync();
    c0.cells[0].marked = false;
    flushSync();
    await fireEvent.click(banner.getByText(/Отметить/));
    await fireEvent.click(banner.getByLabelText("Скрыть Shazam"));
    expect(store.shazamTrack).toBeNull();

    const overlay = render(BingoOverlay, { props: { store } });
    expect(overlay.container.querySelector(".bingo-overlay")).toBeNull();
    store.bingoOverlay = {
      phrase: "Да, детка!",
      meta: "Личная · Столбец A",
      remaining: 4,
      nextSlotIndex: 0,
      songs: ["[A1] ABBA — SOS"],
      extraWins: ["Ряд 1 · «Бинго!»"],
    };
    flushSync();
    await fireEvent.click(overlay.getByText(/Отметить приз выданным/));
    expect(store.bingoOverlay).toBeNull();
    expect(store.game.prizeMarks[0]).toBe(true);

    store.bingoOverlay = {
      phrase: "Бинго!",
      meta: "Личная · Ряд 1",
      remaining: 0,
      nextSlotIndex: -1,
      songs: ["[A1] ABBA — SOS"],
      extraWins: [],
    };
    flushSync();
    await fireEvent.click(overlay.getByText("Продолжить игру"));
    expect(store.bingoOverlay).toBeNull();

    // PinModal with real pinError triggered by failed submitPin
    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      json: async () => ({ detail: "Bad PIN" }),
    });
    store.pinInput = "0000";
    await store.submitPin();
    const pinView = render(PinModal, { props: { store } });
    expect(pinView.getByText("Bad PIN")).toBeTruthy();
    await fireEvent.input(pinView.container.querySelector("input"), { target: { value: "1234" } });
    store.submitPin = vi.fn();
    await fireEvent.submit(pinView.container.querySelector("form"));
    expect(store.submitPin).toHaveBeenCalled();
    await fireEvent.click(pinView.getByLabelText("Закрыть"));
    pinView.unmount();

    // RulesModal
    store.resetAllCardsMarks = vi.fn();
    const rulesView = render(RulesModal, { props: { store } });
    await fireEvent.click(rulesView.getByText("Копировать MCP"));
    navigator.clipboard.writeText.mockRejectedValueOnce(new Error("deny"));
    await fireEvent.click(rulesView.getByText("Копировать MCP"));
    await fireEvent.click(rulesView.getByText(/Новый раунд/));
    expect(store.resetAllCardsMarks).toHaveBeenCalled();
    await fireEvent.click(rulesView.getByLabelText("Закрыть"));
  });
});
