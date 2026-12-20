import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HttpError,
  apiFetch,
  batchMarkLabel,
  buildLinks,
  escapeAttrUrl,
  formatTime,
  trackKey,
  vibrate,
} from "../src/lib/api.js";
import {
  CENTER_4X9_INDICES,
  CROSS_5X5_INDICES,
  PATTERNS,
  evaluateCard,
  getAllowedPatternsForCard,
  getCallPhrase,
  getPatternLabel,
  isTeamCard,
  normalizePatternForCard,
} from "../src/lib/bingo.js";
import { findActiveLyricIndex, parseSyncedLyrics } from "../src/lib/lyrics.js";
import {
  cellCoord,
  findMatchesAcrossCards,
  matchScore,
  normalizePhonetic,
  normalizeText,
  searchCardsLocal,
} from "../src/lib/matcher.js";
import {
  applySongListToCard,
  cellTextKey,
  decodeCardsFromHash,
  encodeCardsToHash,
  exportDeckPayload,
  normalizeImportedCard,
  parseSongList,
} from "../src/lib/share.js";
import {
  buildDemoCells,
  createCard,
  createEmptyCell,
  getSavedPin,
  loadState,
  saveState,
  setSavedPin,
  upsertLibraryTrack,
} from "../src/lib/storage.js";

describe("api.js", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("handles vibrate with and without support/errors", () => {
    const vib = vi.fn();
    Object.defineProperty(navigator, "vibrate", { value: vib, configurable: true });
    vibrate([10, 20]);
    expect(vib).toHaveBeenCalledWith([10, 20]);

    Object.defineProperty(navigator, "vibrate", {
      value: () => {
        throw new Error("blocked");
      },
      configurable: true,
    });
    expect(() => vibrate(10)).not.toThrow();

    Object.defineProperty(navigator, "vibrate", { value: undefined, configurable: true });
    expect(() => vibrate(10)).not.toThrow();
  });

  it("sanitizes URLs safely", () => {
    expect(escapeAttrUrl("")).toBe("");
    expect(escapeAttrUrl("https://z.hara.center/a")).toBe("https://z.hara.center/a");
    expect(escapeAttrUrl("http://localhost/b")).toBe("http://localhost/b");
    expect(escapeAttrUrl("data:image/png;base64,AA==")).toBe("data:image/png;base64,AA==");
    expect(escapeAttrUrl("javascript:alert(1)")).toBe("");
    const origURL = globalThis.URL;
    globalThis.URL = class {
      constructor() {
        throw new Error("bad");
      }
    };
    expect(escapeAttrUrl("https://bad")).toBe("");
    globalThis.URL = origURL;
  });

  it("formats timestamps, keys, links, and batch labels", () => {
    expect(formatTime(0)).toBe("");
    expect(formatTime(Date.UTC(2026, 0, 1, 12, 5))).toMatch(/\d{2}:\d{2}/);
    expect(trackKey({ artist: " ABBA ", title: " SOS " })).toBe("abba::sos");
    expect(trackKey({})).toBe("::");

    const custom = { links: { shazam: "https://s" } };
    expect(buildLinks(custom)).toBe(custom.links);
    const built = buildLinks({
      artist: "Кино",
      title: "Звезда",
      shazam_url: "https://sh",
      apple_music_url: "https://am",
    });
    expect(built.shazam).toBe("https://sh");
    expect(built.apple_music).toBe("https://am");
    const fallback = buildLinks({});
    expect(fallback.spotify).toContain("open.spotify.com");

    expect(batchMarkLabel([{ cardId: "a" }, { cardId: "b" }])).toBe("✓ Отметить на обеих");
    expect(batchMarkLabel([{ cardId: "a" }])).toBe("✓ Отметить на всех (1)");
  });

  it("handles apiFetch success, 401, JSON errors, and non-JSON errors", async () => {
    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      status: 200,
      ok: true,
      json: async () => ({ ok: true }),
    });
    await expect(apiFetch("/api/ok", "1234")).resolves.toEqual({ ok: true });
    const reqInit = globalThis.fetch.mock.calls[0][1];
    expect(reqInit.headers.get("X-Access-Pin")).toBe("1234");

    globalThis.fetch = vi.fn().mockResolvedValueOnce({ status: 401, ok: false });
    await expect(apiFetch("/api/sec", "")).rejects.toMatchObject({ status: 401 });

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      status: 422,
      ok: false,
      json: async () => ({ detail: "Плохой запрос" }),
    });
    await expect(apiFetch("/api/bad", "")).rejects.toEqual(new HttpError("Плохой запрос", 422));

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      status: 503,
      ok: false,
      json: async () => {
        throw new Error("not json");
      },
    });
    await expect(apiFetch("/api/down", "")).rejects.toMatchObject({
      status: 503,
      message: "Ошибка сервера (503)",
    });

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      status: 500,
      ok: false,
      json: async () => ({ other: 1 }),
    });
    await expect(apiFetch("/api/nodetail", "")).rejects.toMatchObject({
      status: 500,
      message: "Ошибка сервера (500)",
    });
  });
});

describe("bingo.js", () => {
  it("enforces ONLY 5 official combinations cleanly", () => {
    expect(PATTERNS.map((p) => p.id)).toEqual(["column", "center", "row", "cross", "full"]);
    expect(CENTER_4X9_INDICES).toEqual([12, 13, 14, 21, 22, 23]);
    expect(CROSS_5X5_INDICES).toEqual([0, 4, 6, 8, 12, 16, 18, 20, 24]);

    const pCard = createCard("Личная", 4, 9);
    const tCard = createCard("Командная", 5, 5);
    expect(isTeamCard(pCard)).toBe(false);
    expect(isTeamCard(tCard)).toBe(true);
    expect(isTeamCard(null)).toBe(false);

    expect(getAllowedPatternsForCard(pCard).map((p) => p.id)).toEqual(["column", "center", "row", "full"]);
    expect(getAllowedPatternsForCard(tCard).map((p) => p.id)).toEqual(["cross", "full"]);

    expect(normalizePatternForCard(pCard, "all")).toBe("full");
    expect(normalizePatternForCard(pCard, "cross")).toBe("column");
    expect(normalizePatternForCard(pCard, "center")).toBe("center");
    expect(normalizePatternForCard(tCard, "column")).toBe("cross");
    expect(normalizePatternForCard(tCard, "all")).toBe("full");

    expect(getPatternLabel("all")).toBe("Всё поле");
    expect(getPatternLabel("unknown")).toBe("Столбец");

    expect(getCallPhrase(pCard, "column")).toBe("Да, детка!");
    expect(getCallPhrase(pCard, "center")).toBe("В яблочко!");
    expect(getCallPhrase(pCard, "row")).toBe("Бинго!");
    expect(getCallPhrase(pCard, "full")).toBe("Заебинго!");
    expect(getCallPhrase(tCard, "cross")).toBe("Аллилуйя!");
    expect(getCallPhrase(tCard, "full")).toBe("Мы вынесли всех!");
  });

  it("evaluates wins, hot cells, small grids, and defaults", () => {
    const pCard = createCard("4x9", 4, 9);
    CENTER_4X9_INDICES.forEach((i) => {
      pCard.cells[i].marked = true;
    });
    const centerWin = evaluateCard(pCard, "center");
    expect(centerWin.isBingo).toBe(true);
    expect(centerWin.winningLabel).toContain("В яблочко!");

    // Row 0 hot (8/9 marked -> missing cell 8)
    for (let c = 0; c < 8; c++) pCard.cells[c].marked = true;
    const hotRow = evaluateCard(pCard, "row");
    expect(hotRow.isBingo).toBe(false);
    expect(hotRow.closestRemaining).toBe(1);
    expect(hotRow.hotCells.has(8)).toBe(true);

    // Column & full default arg
    pCard.cells[0].marked = true;
    pCard.cells[9].marked = true;
    pCard.cells[18].marked = true;
    pCard.cells[27].marked = true;
    expect(evaluateCard(pCard).isBingo).toBe(true);
    expect(evaluateCard(pCard, "full").isBingo).toBe(false);

    // Tiny grid edge cases (center on 2x2 is empty, cross on 4x9 fallback vs small 2x2)
    const tiny = createCard("2x2", 2, 2);
    tiny.cells[0].marked = true;
    tiny.cells[1].marked = true;
    tiny.cells[2].is_free = true;
    const noSets = evaluateCard(tiny, "center");
    expect(noSets.closestRemaining).toBe(0);
    expect(noSets.isBingo).toBe(false);

    const tCard = createCard("5x5", 5, 5);
    CROSS_5X5_INDICES.forEach((i) => {
      tCard.cells[i].marked = true;
    });
    const tWin = evaluateCard(tCard, "cross");
    expect(tWin.isBingo).toBe(true);
    expect(tWin.winningLabel).toContain("Аллилуйя!");

    const nonSquareCross = createCard("3x4", 3, 4);
    expect(evaluateCard({ ...nonSquareCross, rows: 5, cols: 5 }, "cross").isBingo).toBe(false);
    // Cover nonSquare getNamedSets cross guard when card dimensions aren't 5x5 via direct full
    const rectCard = createCard("2x3", 2, 3);
    rectCard.cells.forEach((c) => {
      c.marked = true;
    });
    expect(evaluateCard(rectCard, "full").isBingo).toBe(true);

    // Empty rows guard (0 sets -> closestRemaining 0) and non-square center fallback
    const nullCellCard = {
      id: "edge",
      rows: 2,
      cols: 2,
      cells: [null, { marked: true }, { marked: false }, { is_free: true }],
    };
    const e1 = evaluateCard(nullCellCard, "center");
    expect(e1.markedCount).toBe(2);
    expect(e1.closestRemaining).toBe(0);

    // Cover cross rows !== cols branch cleanly by checking 3x3 cross too
    const sq3 = createCard("3x3", 3, 3);
    expect(evaluateCard(sq3, "column").closestRemaining).toBe(3);

    // Check column sorting when cols have different missing counts
    const rectCols = createCard("2x3b", 2, 3);
    rectCols.cells[2].marked = true; // col 2 needs only 1, col 0 & 1 need 2
    const colEval = evaluateCard(rectCols, "column");
    expect(colEval.closestRemaining).toBe(1);
    expect(colEval.closestName).toBe("Столбец 3");
  });
});

describe("lyrics.js", () => {
  it("parses timestamps and locates active karaoke lines", () => {
    expect(parseSyncedLyrics(null)).toEqual([]);
    expect(parseSyncedLyrics("")).toEqual([]);
    const parsed = parseSyncedLyrics(
      "no tag line\n[00:12.50]\n[01:02.123] Second\n[00:05.1][00:20] Chorus"
    );
    expect(parsed.map((l) => [l.timeSec, l.text])).toEqual([
      [5.1, "Chorus"],
      [20, "Chorus"],
      [62.123, "Second"],
    ]);
    expect(findActiveLyricIndex([], 10)).toBe(-1);
    expect(findActiveLyricIndex(parsed, 1)).toBe(-1);
    expect(findActiveLyricIndex(parsed, 21)).toBe(1);
    expect(findActiveLyricIndex(parsed, 100)).toBe(2);
  });
});

describe("matcher.js", () => {
  it("normalizes, transliterates, scores phonetic & token similarity, and searches cards", () => {
    expect(normalizeText("")).toBe("");
    expect(normalizeText("Ёлка - Прованс (Live) feat. X")).toBe("елка прованс");
    expect(normalizePhonetic("")).toBe("");
    expect(normalizePhonetic("Щука & Charlie")).toContain("shkhuka");

    expect(matchScore("", "", "Title", "Artist")).toBe(0);
    expect(matchScore("Title", "", "", "")).toBe(0);
    expect(matchScore("SOS", "ABBA", "SOS", "ABBA")).toBe(1);
    expect(matchScore("Superstar Track Name", "Queen", "Superstar Track Name", "ABBA")).toBeGreaterThan(0.7);
    expect(matchScore("ABBA", "SOS", "SOS", "ABBA")).toBeGreaterThan(0.8);
    expect(matchScore("Completely Different", "ABBA", "Waterloo", "ABBA")).toBeLessThan(0.5);
    expect(matchScore("One Long Word Match Here", "Artist A", "Word", "Artist B")).toBeGreaterThan(0);

    // Substring >=4 and >=3 branches
    expect(matchScore("Dancing", "", "Queen Dancing Night", "")).toBeGreaterThan(0.7);
    expect(matchScore("Sun", "", "Sunn", "")).toBeGreaterThan(0.7);
    expect(matchScore("Cat", "", "Scattered Leaves Falling", "")).toBeGreaterThan(0.55);

    // Token intersect, prefix hits, single char tokens
    expect(matchScore("a 2025 star song", "", "another star song 2025", "")).toBeGreaterThan(0.5);
    expect(matchScore("alpha beta", "", "alphabeta gammax", "")).toBeGreaterThan(0.1);
    expect(matchScore("zz qq", "", "aa bb", "")).toBeLessThan(0.5);
    expect(matchScore("x", "", "y", "")).toBeLessThan(0.5);

    // Title-only cell vs title+artist query
    expect(matchScore("Dancing Queen", "ABBA", "Dancing Queen", "")).toBeGreaterThan(0.78);
    expect(matchScore("Different", "ABBA", "Other", "")).toBeLessThan(0.5);
    expect(matchScore("ABBA", "", "Dancing Queen", "ABBA")).toBe(1);
    expect(matchScore("", "ABBA", "SOS", "ABBA")).toBe(1);

    expect(cellCoord(0, 8)).toBe("I1");
    expect(cellCoord(1, 10)).toBe("112");

    const card = createCard("4x9", 4, 9);
    card.cells[0] = { artist: "ABBA", title: "SOS", raw: "ABBA — SOS", marked: false, is_free: false };
    card.cells[1] = createEmptyCell(true);
    card.cells[2] = createEmptyCell(false);
    expect(findMatchesAcrossCards([card], "SOS", "ABBA").length).toBe(1);
    expect(searchCardsLocal([card], "")).toEqual([]);
    expect(searchCardsLocal([card], "ABBA").length).toBe(1);
    expect(searchCardsLocal([card], "totallymissingnomatch")).toEqual([]);
    expect(searchCardsLocal([card], "abba").length).toBe(1);
    // Fuzzy local search hit without substring containment
    card.cells[3] = { artist: "Qwerty", title: "Baterikaa", raw: "", marked: false, is_free: false };
    expect(searchCardsLocal([card], "Batareika").some((m) => m.cellIndex === 3)).toBe(true);
  });
});

describe("storage.js & share.js", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("handles defaults, state roundtrips, corrupt JSON, and quota errors", () => {
    const def = loadState();
    expect(def.cards.length).toBe(2);
    expect(def.cards[0].rows).toBe(4);
    expect(def.cards[0].cols).toBe(9);
    expect(def.cards[1].rows).toBe(5);
    expect(def.cards[1].cols).toBe(5);
    expect(def.cards[1].cells[12].is_free).toBe(false);

    saveState(def);
    expect(loadState().cards.length).toBe(2);

    localStorage.setItem("zaebingo_state_v1", JSON.stringify({ cards: [] }));
    expect(loadState().cards.length).toBe(2);

    localStorage.setItem(
      "zaebingo_state_v1",
      JSON.stringify({ cards: [{ id: "x", rows: 5, cols: 5, cells: [] }], activeCardId: "missing" })
    );
    expect(loadState().activeCardId).toBe("x");

    localStorage.setItem("zaebingo_state_v1", "{bad");
    expect(loadState().cards.length).toBe(2);

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("full");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(getSavedPin()).toBe("");
    expect(() => saveState(def)).not.toThrow();
    expect(() => setSavedPin("123")).not.toThrow();
  });

  it("handles saved PIN and library upsert + 250 cap + demo cells", () => {
    setSavedPin("9876");
    expect(getSavedPin()).toBe("9876");
    setSavedPin("");
    expect(getSavedPin()).toBe("");

    const st = { library: [] };
    const t1 = upsertLibraryTrack(st, { artist: "A", title: "B", preview_url: "p", cover_url: "c", lyrics: ["L"] }, 1);
    expect(t1.matchedCount).toBe(1);
    upsertLibraryTrack(st, { artist: "", title: "" });
    const t1u = upsertLibraryTrack(st, { artist: "A", title: "B", lyrics: [] }, 0);
    expect(t1u.lyrics).toEqual(["L"]);
    expect(t1u.preview_url).toBe("p");
    expect(t1u.cover_url).toBe("c");
    expect(upsertLibraryTrack(st, { artist: "A", title: "B", lyrics: ["New"], preview_url: "p2" }).lyrics).toEqual(["New"]);

    for (let i = 0; i < 260; i++) {
      upsertLibraryTrack(st, { artist: `X${i}`, title: `T${i}` });
    }
    expect(st.library.length).toBe(250);

    const demo = buildDemoCells(5, 5);
    expect(demo.length).toBe(25);
    expect(buildDemoCells().length).toBe(36);
  });

  it("handles share link parsing, card normalization, mark preservation, and gzip hash errors", async () => {
    expect(parseSongList("")).toEqual([]);
    expect(parseSongList("A — 1; B - 2\r\nFREE\n\nSolo")).toEqual(["A — 1", "B - 2", "FREE", "", "Solo"]);
    expect(cellTextKey(null)).toBe("");
    expect(cellTextKey({ is_free: true })).toBe("FREE");
    expect(cellTextKey({ artist: "ABBA", title: "SOS", raw: "" })).toBe("ABBA — SOS");
    expect(cellTextKey({ artist: "", title: "Solo", raw: "" })).toBe("Solo");

    const baseCard = createCard("Test", 2, 2, [
      { artist: "ABBA", title: "SOS", raw: "ABBA — SOS", marked: true },
      { artist: "", title: "Solo", raw: "Solo", marked: false },
    ]);
    expect(() => applySongListToCard(baseCard, "X", 2, 2, "1\n2\n3\n4\n5")).toThrow();
    const updated = applySongListToCard(baseCard, "", "", "", "ABBA — SOS\nB - T\nFREE\n");
    expect(updated.name).toBe("Test");
    expect(updated.cells[0].marked).toBe(true);
    expect(updated.cells[1].artist).toBe("B");
    expect(updated.cells[2].is_free).toBe(true);
    expect(updated.cells[3].title).toBe("");

    expect(exportDeckPayload([updated])[0].goal).toBe("column");
    expect(exportDeckPayload([{ ...updated, cells: [null] }])[0].marks).toEqual([false]);

    await expect(encodeCardsToHash([])).rejects.toThrow();

    const hash = await encodeCardsToHash([updated]);
    expect(hash.startsWith("#cards=")).toBe(true);
    const decoded = await decodeCardsFromHash(hash);
    expect(decoded.cards[0].cells[0].title).toBe("SOS");
    expect(decoded.goal).toBe("column");

    const hashSongsOnly = await (async () => {
      const gz = await encodeCardsToHash([{
        name: "S",
        rows: 5,
        cols: 5,
        cells: [{ artist: "", title: "Track", raw: "Track", marked: true, is_free: false }],
      }]);
      return gz;
    })();
    expect((await decodeCardsFromHash(hashSongsOnly)).cards[0].rows).toBe(5);

    expect(normalizeImportedCard(null)).toBeNull();
    expect(normalizeImportedCard({ name: "Bad" })).toBeNull();
    expect(normalizeImportedCard({ songs: ["A"], marks: [true] }).cells[0].marked).toBe(true);
    expect(normalizeImportedCard({ songs: [""] }).rows).toBe(4);
    expect(normalizeImportedCard({ cells: [{ is_free: true }] }).cells[0].title).toBe("FREE");

    await expect(decodeCardsFromHash("")).rejects.toThrow();
    await expect(decodeCardsFromHash("#cards=")).rejects.toThrow();
    await expect(decodeCardsFromHash(`#cards=${"a".repeat(65000)}`)).rejects.toThrow();

    // Size limit on encode (>48000 bytes compressed)
    const origResp = globalThis.Response;
    globalThis.Response = class extends origResp {
      arrayBuffer() {
        return Promise.resolve(new Uint8Array(49000).buffer);
      }
    };
    await expect(encodeCardsToHash([updated])).rejects.toThrow();
    globalThis.Response = origResp;

    // Decode errors: >1MB bomb & invalid array & zero normalized items
    const encPayload = async (obj) => {
      const s = new Response(JSON.stringify(obj)).body.pipeThrough(new CompressionStream("gzip"));
      const b = new Uint8Array(await new Response(s).arrayBuffer());
      let bin = "";
      b.forEach((x) => {
        bin += String.fromCharCode(x);
      });
      return `#cards=${btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`;
    };
    await expect(decodeCardsFromHash(await encPayload("not-arr"))).rejects.toThrow();
    await expect(decodeCardsFromHash(await encPayload([{}]))).rejects.toThrow();

    // Mock 1MB decompression overflow
    const bigStream = new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(new Uint8Array(1048577));
        ctrl.close();
      },
    });
    const fakeResp = globalThis.Response;
    let callNum = 0;
    globalThis.Response = function (...args) {
      callNum++;
      if (callNum === 1) {
        return {
          body: {
            pipeThrough: () => bigStream,
          },
        };
      }
      return new fakeResp(...args);
    };
    await expect(decodeCardsFromHash("#cards=AAAA")).rejects.toThrow();
    globalThis.Response = fakeResp;
  });
});
