import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/scanner.js", () => ({
  uploadCardPhoto: vi.fn(),
}));

import CardSettingsModal from "../src/components/CardSettingsModal.svelte";
import CellModal from "../src/components/CellModal.svelte";
import ClosestModal from "../src/components/ClosestModal.svelte";
import GoalModal from "../src/components/GoalModal.svelte";
import LibraryModal from "../src/components/LibraryModal.svelte";
import ScanModal from "../src/components/ScanModal.svelte";
import ShazamSearchModal from "../src/components/ShazamSearchModal.svelte";
import TrackList from "../src/components/TrackList.svelte";
import TrackModal from "../src/components/TrackModal.svelte";
import { uploadCardPhoto } from "../src/lib/scanner.js";
import { createGameStore } from "../src/lib/store.svelte.js";

function makeStore() {
  return createGameStore({
    isRecording: false,
    recordSample: vi.fn(),
    stopEarly: vi.fn(),
    cancel: vi.fn(),
  });
}

describe("Modal & feature Svelte components", () => {
  beforeEach(() => {
    localStorage.clear();
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders ScanModal across pick, loading, and review steps", async () => {
    const store = makeStore();
    const view = render(ScanModal, { props: { store } });

    const sel = view.container.querySelector("select");
    await fireEvent.change(sel, { target: { value: "4x9" } });
    const fileInputs = view.container.querySelectorAll('input[type="file"]');
    Object.defineProperty(fileInputs[0], "files", { value: [], configurable: true });
    await fireEvent.change(fileInputs[0]);

    let scanResolve;
    uploadCardPhoto.mockImplementationOnce(() => new Promise((r) => { scanResolve = r; }));
    const f = new File(["img"], "card.jpg", { type: "image/jpeg" });
    Object.defineProperty(fileInputs[1], "files", { value: [f], configurable: true });
    const pScan = fireEvent.change(fileInputs[1]);
    await Promise.resolve();
    flushSync();
    expect(view.getByText(/Распознаю песни/)).toBeTruthy();

    scanResolve({
      rows: 2,
      cols: 2,
      confidence: "",
      cells: [
        { title: "T", artist: "A", already_marked: false },
        { title: "Marked", artist: "Art", already_marked: true },
      ],
    });
    await pScan;
    flushSync();
    expect(view.getByText(/high/)).toBeTruthy();

    const txtInputs = view.container.querySelectorAll('input[type="text"]');
    await fireEvent.input(txtInputs[0], { target: { value: "Scan1" } });
    await fireEvent.input(txtInputs[1], { target: { value: "Title2" } });
    await fireEvent.input(txtInputs[2], { target: { value: "Artist2" } });
    store.scanReviewData.confidence = "0.95";
    flushSync();

    store.saveScannedCard = vi.fn();
    await fireEvent.click(view.getByText("Заменить текущую"));
    await fireEvent.click(view.getByText("Добавить новой"));
    expect(store.saveScannedCard).toHaveBeenCalledWith(true);
    expect(store.saveScannedCard).toHaveBeenCalledWith(false);
    await fireEvent.click(view.getByLabelText("Закрыть"));
  });

  it("renders ShazamSearchModal and TrackList interactions", async () => {
    const store = makeStore();
    store.ensurePinThen = vi.fn((fn) => fn());
    store.runShazamCharts = vi.fn();
    store.recognizeAudioFile = vi.fn();
    store.openTrackDrawer = vi.fn();
    store.toggleFavorite = vi.fn();

    const searchView = render(ShazamSearchModal, { props: { store } });
    await fireEvent.input(searchView.getByPlaceholderText(/Исполнитель/), { target: { value: "abba" } });
    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        results: [
          { title: "SOS", artist: "ABBA", album: "ABBA", cover_url: "https://x/1.jpg", lyrics_snippet: "...SOS...", matchedCount: 1 },
          { title: "Empty", artist: "B", matchedCount: 0 },
        ],
      }),
    });
    await fireEvent.submit(searchView.container.querySelector("form"));
    await Promise.resolve();
    flushSync();

    await fireEvent.click(searchView.getByText("По строчке текста"));
    expect(store.shazamSearchMode).toBe("lyrics");

    await fireEvent.change(searchView.container.querySelector("select"), { target: { value: "ru" } });
    await fireEvent.click(searchView.getByText(/Топ-чарт/));
    expect(store.runShazamCharts).toHaveBeenCalledWith("ru");

    const audioInput = searchView.container.querySelector('input[type="file"]');
    Object.defineProperty(audioInput, "files", { value: [], configurable: true });
    await fireEvent.change(audioInput);
    const clip = new File(["aud"], "a.mp3", { type: "audio/mpeg" });
    Object.defineProperty(audioInput, "files", { value: [clip], configurable: true });
    await fireEvent.change(audioInput);
    expect(store.recognizeAudioFile).toHaveBeenCalledWith(clip);

    // Search with non-empty empty-result message and result click
    await fireEvent.click(searchView.getAllByText("На карточках")[0]);
    expect(store.shazamTrack.title).toBe("SOS");

    globalThis.fetch = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ results: [] }) });
    await store.runShazamSearch("empty");
    flushSync();
    expect(searchView.getByText(/Ничего не найдено/)).toBeTruthy();
    await fireEvent.click(searchView.getByLabelText("Закрыть"));

    // Standalone TrackList with showTime=true
    const onFind = vi.fn();
    store.game.library = [{ artist: "ABBA", title: "SOS", favorite: true }];
    const listView = render(TrackList, {
      props: {
        store,
        emptyText: "Пусто",
        showTime: true,
        onFindCards: onFind,
        items: [
          { artist: "ABBA", title: "SOS", timestamp: 1700000000000, matchedCount: 1 },
          { artist: "Kino", title: "NoTime", timestamp: 0, matchedCount: 0 },
        ],
      },
    });
    await fireEvent.click(listView.getAllByText("Инфо")[0]);
    await fireEvent.click(listView.getAllByText("На карточках")[1]);
    await fireEvent.click(listView.getAllByText("★")[0]);
    expect(store.openTrackDrawer).toHaveBeenCalled();
    expect(onFind).toHaveBeenCalled();
    expect(store.toggleFavorite).toHaveBeenCalled();
  });

  it("renders TrackModal with cover, preview, karaoke synced & plain lyrics, and loading/error states", async () => {
    const store = makeStore();
    const audioEl = document.createElement("audio");
    let paused = false;
    let timeVal = 2;
    Object.defineProperty(audioEl, "paused", { get: () => paused, configurable: true });
    Object.defineProperty(audioEl, "currentTime", { get: () => timeVal, set: (v) => { timeVal = v; }, configurable: true });
    Object.defineProperty(audioEl, "duration", { get: () => 10, configurable: true });
    audioEl.play = vi.fn().mockResolvedValue(undefined);
    audioEl.pause = vi.fn(() => { paused = true; });
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false });
    await store.init(audioEl);

    const emptyView = render(TrackModal, { props: { store } });
    expect(emptyView.container.querySelector(".modal-card")).toBeNull();
    emptyView.unmount();

    // Opening track drawer with loading -> plain/synced -> karaoke toggle
    let lyricsResolve;
    globalThis.fetch = vi.fn().mockImplementation(() => new Promise((r) => { lyricsResolve = r; }));
    const openPending = store.openTrackDrawer({
      title: "SOS",
      artist: "ABBA",
      album: "ABBA",
      release_date: "1975",
      cover_url: "https://x/c.jpg",
      preview_url: "https://x/p.m4a",
      synced_lyrics: "[00:01] First line\n[00:10] Second line",
      lyrics: [],
    });
    const view = render(TrackModal, { props: { store } });
    expect(view.getByText("Загружаю текст...")).toBeTruthy();

    lyricsResolve({
      ok: true,
      json: async () => ({ found: true, plain_lyrics: ["Plain line"], synced_lyrics: "[00:01] First line\n[00:10] Second line" }),
    });
    await openPending;

    // Trigger PreviewPlayer update so playerState.url matches preview_url and playing=true
    store.togglePreview("https://x/p.m4a");
    audioEl.dispatchEvent(new Event("timeupdate"));
    flushSync();
    await fireEvent.click(view.getByText(/Пауза/));
    await fireEvent.click(view.getByText(/избранн/));
    await fireEvent.click(view.getByText(/Караоке/));
    flushSync();
    expect(view.getByText("Plain line")).toBeTruthy();

    // Error state from openTrackDrawer
    globalThis.fetch = vi.fn().mockRejectedValueOnce(new Error("Ошибка текста"));
    await store.openTrackDrawer({ title: "Fail", artist: "A", lyrics: [] });
    flushSync();
    expect(view.getByText("Ошибка текста")).toBeTruthy();

    // Instrumental (no lyrics, non-matching preview)
    globalThis.fetch = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ found: false }) });
    await store.openTrackDrawer({ title: "Instrumental", preview_url: "https://other.m4a", lyrics: [] });
    flushSync();
    await fireEvent.click(view.getByLabelText("Закрыть"));
  });

  it("renders LibraryModal, GoalModal, CardSettingsModal, CellModal, ClosestModal", async () => {
    const store = makeStore();
    store.recheckLibrary = vi.fn();
    store.copyLibraryPlaylist = vi.fn();
    store.clearLibrary = vi.fn();
    store.game.library = [{ artist: "ABBA", title: "SOS", favorite: false }];

    // LibraryModal
    const libView = render(LibraryModal, { props: { store } });
    await fireEvent.click(libView.getByText("★ Избранное"));
    await fireEvent.click(libView.getByText("Все треки"));
    await fireEvent.input(libView.getByPlaceholderText(/Фильтр/), { target: { value: "ABBA" } });
    await fireEvent.click(libView.getByText(/Проверить/));
    await fireEvent.click(libView.getByText(/Плейлист/));
    await fireEvent.click(libView.getByText(/Очистить/));
    await fireEvent.click(libView.getByText("На карточках"));
    await fireEvent.click(libView.getByLabelText("Закрыть"));
    libView.unmount();

    // GoalModal (full 13-prize round tracker + game toggles)
    store.game.prizeMarks[0] = true;
    store.togglePrizeSlot = vi.fn();
    store.setAutoMark = vi.fn();
    store.setAutoInterval = vi.fn();
    store.setWakeLock = vi.fn();
    const goalView = render(GoalModal, { props: { store } });
    expect(goalView.getByText(/Личная 4×9 \(10 призов\)/)).toBeTruthy();
    expect(goalView.getByText(/Командная 5×5 \(3 приза\)/)).toBeTruthy();
    await fireEvent.click(goalView.getByLabelText("Да, детка!: приз 1"));
    expect(store.togglePrizeSlot).toHaveBeenCalledWith(0);
    const boxes = goalView.container.querySelectorAll('input[type="checkbox"]');
    await fireEvent.click(boxes[0]);
    await fireEvent.click(boxes[1]);
    await fireEvent.change(goalView.container.querySelector("select"), { target: { value: "20" } });
    await fireEvent.click(goalView.getByLabelText("Закрыть"));
    goalView.unmount();

    // CardSettingsModal (with db_enabled = false then true)
    store.selectCard(store.game.cards[0].id);
    store.serverConfig.db_enabled = false;
    store.updateCardMeta = vi.fn();
    store.loadDemoIntoActiveCard = vi.fn();
    store.downloadActiveCardPdf = vi.fn();
    store.downloadAllCardsPdf = vi.fn();
    store.loadPresetDeck = vi.fn();
    store.syncDeckToServer = vi.fn();
    store.ensurePinThen = vi.fn((fn) => fn());
    store.applyBulkSongs = vi.fn();
    store.shareDeckLink = vi.fn();
    store.clearActiveCardMarks = vi.fn();
    store.deleteActiveCard = vi.fn();
    store.importCardJson = vi.fn();

    const cfgView = render(CardSettingsModal, { props: { store } });
    expect(cfgView.queryByText(/Билеты из БД/)).toBeNull();
    store.serverConfig.db_enabled = true;
    flushSync();
    await fireEvent.click(cfgView.getByText(/Личная 4×9/));
    await fireEvent.click(cfgView.getByText(/Командная 5×5/));
    await fireEvent.click(cfgView.getByText(/Демо-песни/));
    await fireEvent.input(cfgView.container.querySelector('input[type="text"]'), { target: { value: "Тест" } });
    await fireEvent.input(cfgView.getByLabelText("Строк"), { target: { value: "4" } });
    await fireEvent.input(cfgView.getByLabelText("Столбцов"), { target: { value: "9" } });
    await fireEvent.submit(cfgView.container.querySelector("form"));
    await fireEvent.click(cfgView.getByText("📄 PDF бланк"));
    await fireEvent.click(cfgView.getByText("✅ PDF с отметками"));
    await fireEvent.click(cfgView.getByText("📑 Все бланки в PDF"));
    await fireEvent.click(cfgView.getByText("🎫 Билеты из БД"));
    await fireEvent.click(cfgView.getByText("💾 Сохранить в БД"));
    const areas = cfgView.container.querySelectorAll("textarea");
    await fireEvent.input(areas[0], { target: { value: "Song 1" } });
    await fireEvent.click(cfgView.getByText("Сохранить список"));
    await fireEvent.click(cfgView.getByText("🔗 Ссылка на колоду"));
    await fireEvent.click(cfgView.getByText("🧹 Снять отметки"));
    await fireEvent.click(cfgView.getByText("📋 Копировать JSON"));
    navigator.clipboard.writeText.mockRejectedValueOnce(new Error("deny"));
    await fireEvent.click(cfgView.getByText("📋 Копировать JSON"));
    await fireEvent.click(cfgView.getByText("🗑 Удалить карточку"));
    await fireEvent.input(areas[1], { target: { value: "{}" } });
    await fireEvent.click(cfgView.getByText("Импортировать JSON"));
    await fireEvent.click(cfgView.getByLabelText("Закрыть"));
    cfgView.unmount();

    // CellModal (null ctx + missing card + valid cell via store.openCellEditor)
    const cellView = render(CellModal, { props: { store } });
    expect(cellView.container.querySelector("form")).toBeNull();
    store.openCellEditor("nonexistent", 0);
    flushSync();
    expect(cellView.container.querySelector("form")).toBeNull();
    store.openCellEditor(store.activeCard.id, 0);
    flushSync();
    store.saveCellEdit = vi.fn();
    const cellInputs = cellView.container.querySelectorAll('input[type="text"]');
    await fireEvent.input(cellInputs[0], { target: { value: "SOS" } });
    await fireEvent.input(cellInputs[1], { target: { value: "ABBA" } });
    await fireEvent.click(cellView.container.querySelector('input[type="checkbox"]'));
    await fireEvent.submit(cellView.container.querySelector("form"));
    expect(store.saveCellEdit).toHaveBeenCalled();
    await fireEvent.click(cellView.getByText("Отмена"));
    store.openCellEditor(store.activeCard.id, 0);
    flushSync();
    await fireEvent.click(cellView.getByLabelText("Закрыть"));
    cellView.unmount();

    // ClosestModal (completed, incomplete, and exhausted simultaneous combinations)
    const c0 = store.activeCard;
    c0.cells[0] = { artist: "A", title: "Track1", raw: "A — Track1", marked: true };
    c0.cells[9] = { artist: "B", title: "Track2", raw: "B — Track2", marked: true };
    c0.cells[18] = { artist: "C", title: "Track3", raw: "C — Track3", marked: true };
    c0.cells[27] = { artist: "D", title: "Track4", raw: "D — Track4", marked: true };
    c0.cells[1] = { artist: "E", title: "HasTitle", raw: "HasTitle", marked: false };
    c0.cells[12] = { artist: "Z", title: "CenterSong", raw: "Z — CenterSong", marked: false };
    const closestView = render(ClosestModal, { props: { store } });
    expect(closestView.getAllByText(/Готово! Кричите/).length).toBeGreaterThan(0);
    expect(closestView.getAllByText(/HasTitle/).length).toBeGreaterThan(0);
    for (let i = 0; i < 4; i++) store.game.prizeMarks[i] = true;
    flushSync();
    expect(closestView.getAllByText(/Разыграно/).length).toBeGreaterThan(0);
    await fireEvent.click(closestView.getByLabelText("Закрыть"));
  });
});
