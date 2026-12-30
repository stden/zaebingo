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
  ALL_PRIZE_RULES,
  CENTER_4X9_INDICES,
  CROSS_5X5_INDICES,
  PERSONAL_RULES,
  PRIZE_COUNT,
  TEAM_RULES,
  cellHasSong,
  evaluateCard,
  getPrizeLedger,
  isCellClosed,
  isTeamCard,
  normalizePrizeMarks,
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
  it("tracks 13 round prizes, simultaneous official rules, blank cells, and exhaustion", () => {
    expect(PRIZE_COUNT).toBe(13);
    expect(PERSONAL_RULES.map((r) => r.id)).toEqual(["column", "center", "row", "full"]);
    expect(TEAM_RULES.map((r) => r.id)).toEqual(["cross", "full"]);
    expect(ALL_PRIZE_RULES.reduce((s, r) => s + r.slotCount, 0)).toBe(13);
    expect(CENTER_4X9_INDICES).toEqual([12, 13, 14, 21, 22, 23]);
    expect(CROSS_5X5_INDICES).toEqual([0, 4, 6, 8, 12, 16, 18, 20, 24]);

    const pCard = createCard("Личная", 4, 9, buildDemoCells(4, 9));
    const tCard = createCard("Командная", 5, 5, buildDemoCells(5, 5));
    expect(isTeamCard(pCard)).toBe(false);
    expect(isTeamCard(tCard)).toBe(true);
    expect(isTeamCard(null)).toBe(false);

    // Prize ledger: fresh, partial, exhausted
    expect(normalizePrizeMarks(null)).toHaveLength(13);
    const ledger0 = getPrizeLedger();
    expect(ledger0.totalRemaining).toBe(13);
    expect(ledger0.rules[0].nextSlotIndex).toBe(0);

    const colExhausted = new Array(13).fill(false);
    colExhausted[0] = colExhausted[1] = colExhausted[2] = colExhausted[3] = true;
    const ledgerColGone = getPrizeLedger(colExhausted);
    expect(ledgerColGone.totalRemaining).toBe(9);
    expect(ledgerColGone.rules[0].exhausted).toBe(true);
    expect(ledgerColGone.rules[0].nextSlotIndex).toBe(-1);

    // Blank cell never closes even if marked = true
    expect(cellHasSong(null)).toBe(false);
    expect(cellHasSong({ artist: "Кино", title: "" })).toBe(true);
    expect(isCellClosed({ artist: "", title: "", marked: true })).toBe(false);
    expect(isCellClosed({ artist: "ABBA", title: "SOS", marked: true })).toBe(true);

    // Simultaneous Column A + Center D2-F3 win on 4x9
    [0, 9, 18, 27, ...CENTER_4X9_INDICES].forEach((i) => {
      pCard.cells[i].marked = true;
    });
    // Row 1 has 8/9 closed -> missing index 8 (hot); Col B (1,10,19,28) has 2/4 closed -> twoAway
    [1, 2, 3, 4, 5, 6, 7, 10].forEach((i) => {
      pCard.cells[i].marked = true;
    });
    const sim = evaluateCard(pCard);
    expect(sim.isBingo).toBe(true);
    expect(sim.completedWins.map((w) => w.call)).toContain("Да, детка!");
    expect(sim.completedWins.map((w) => w.call)).toContain("В яблочко!");
    expect(sim.hotCells.has(8)).toBe(true);
    expect(sim.oneAwayCount).toBeGreaterThanOrEqual(1);
    expect(sim.twoAwayCount).toBeGreaterThanOrEqual(1);

    // Two rules sharing the same 1-away corner cell 0 (exercises hotSeen deduplication)
    const sharedHot = createCard("4x9-hot", 4, 9, buildDemoCells(4, 9));
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 18, 27].forEach((i) => {
      sharedHot.cells[i].marked = true;
    });
    expect(evaluateCard(sharedHot).hotTargets.filter((t) => t.idx === 0)).toHaveLength(1);

    // When Column prizes are exhausted, only Center remains winning
    const noColWin = evaluateCard(pCard, colExhausted);
    expect(noColWin.completedWins.map((w) => w.call)).toEqual(["В яблочко!"]);

    // Exhaust all personal prizes
    const allPersonalGone = new Array(13).fill(false).map((_, i) => i < 10);
    const exhaustedEval = evaluateCard(pCard, allPersonalGone);
    expect(exhaustedEval.allExhausted).toBe(true);
    expect(exhaustedEval.isBingo).toBe(false);

    // Team 5x5: completing row 0 alone gives NO prize!
    [0, 1, 2, 3, 4].forEach((i) => {
      tCard.cells[i].marked = true;
    });
    const rowOnlyTeam = evaluateCard(tCard);
    expect(rowOnlyTeam.isBingo).toBe(false);

    // Team 5x5 cross win -> "Аллилуйя!"
    CROSS_5X5_INDICES.forEach((i) => {
      tCard.cells[i].marked = true;
    });
    const teamCross = evaluateCard(tCard);
    expect(teamCross.isBingo).toBe(true);
    expect(teamCross.primaryWin.call).toBe("Аллилуйя!");

    // Team full blackout
    tCard.cells.forEach((c) => {
      c.marked = true;
    });
    expect(evaluateCard(tCard).completedWins.map((w) => w.call)).toEqual(["Аллилуйя!", "Мы вынесли всех!"]);

    // Tiny grid (2x2 center skipped; missingBlankCount tie-break; hot cell blank ignored; column fallback)
    const tiny = createCard("2x2", 2, 2, [
      { artist: "A", title: "1", marked: true },
      { artist: "B", title: "2", marked: false },
      { artist: "C", title: "3", marked: true },
      createEmptyCell(), // blank cell at B2
    ]);
    // Column A (0,2) wins! Column B (1,3) misses 2; Row 0 (0,1) misses 1 (has song -> hot!), Row 1 (2,3) misses 1 (blank -> NOT hot!)
    const tinyEval = evaluateCard(tiny);
    expect(tinyEval.isBingo).toBe(true);
    expect(tinyEval.hotCells.has(1)).toBe(true);
    expect(tinyEval.hotCells.has(3)).toBe(false);

    // Verify nextTarget prefers non-blank tie-break when two lines both miss 1 cell
    const tie = createCard("2x2-tie", 2, 2, [
      { artist: "A", title: "1", marked: true },
      createEmptyCell(), // Row 1 missing blank
      { artist: "C", title: "3", marked: false }, // Col 1 missing song
      { artist: "D", title: "4", marked: false },
    ]);
    const tieEval = evaluateCard(tie);
    expect(tieEval.nextTarget.name).toBe("Столбец A");
    expect(evaluateCard(tie, colExhausted).nextTarget.name).toBe("Ряд 1");

    // Exhausted best line beats an equal-missing exhausted line with fewer blanks
    const blankRowDone = createCard("2x2-done", 2, 2, [
      { artist: "A", title: "1", marked: true },
      { artist: "B", title: "2", marked: true },
      { artist: "C", title: "3", marked: false },
      { artist: "D", title: "4", marked: false },
    ]);
    expect(evaluateCard(blankRowDone).nextTarget.name).toBe("Столбец A");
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
    card.cells[0] = { artist: "ABBA", title: "SOS", raw: "ABBA — SOS", marked: false };
    card.cells[1] = createEmptyCell();
    card.cells[2] = createEmptyCell();
    card.cells[4] = { artist: "ABBA", title: "SOS Remix", raw: "ABBA — SOS Remix", marked: false };
    expect(findMatchesAcrossCards([card], "SOS", "ABBA").length).toBe(2);
    expect(searchCardsLocal([card], "")).toEqual([]);
    expect(searchCardsLocal([card], "ABBA").length).toBe(2);
    expect(searchCardsLocal([card], "totallymissingnomatch")).toEqual([]);
    expect(searchCardsLocal([card], "abba").length).toBe(2);
    // Fuzzy local search hit without substring containment
    card.cells[3] = { artist: "Qwerty", title: "Baterikaa", raw: "", marked: false };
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
    expect(def.prizeMarks).toHaveLength(13);
    expect(def.prizeMarks.every((m) => m === false)).toBe(true);

    saveState(def);
    expect(loadState().cards.length).toBe(2);

    localStorage.setItem("zaebingo_state_v1", JSON.stringify({ cards: [] }));
    expect(loadState().cards.length).toBe(2);

    localStorage.setItem(
      "zaebingo_state_v1",
      JSON.stringify({ cards: [{ id: "x", rows: 5, cols: 5, cells: [] }, { name: "", cells: [] }], activeCardId: "missing" })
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
    expect(parseSongList("A — 1; B - 2\r\n\nSolo")).toEqual(["A — 1", "B - 2", "", "Solo"]);
    expect(cellTextKey(null)).toBe("");
    expect(cellTextKey({ artist: "ABBA", title: "SOS", raw: "" })).toBe("ABBA — SOS");
    expect(cellTextKey({ artist: "", title: "Solo", raw: "" })).toBe("Solo");
    expect(cellTextKey({ artist: "", title: "", raw: "" })).toBe("");

    const baseCard = createCard("Test", 2, 2, [
      { artist: "ABBA", title: "SOS", raw: "ABBA — SOS", marked: true },
      { artist: "", title: "Solo", raw: "Solo", marked: false },
    ]);
    expect(() => applySongListToCard(baseCard, "X", 2, 2, "1\n2\n3\n4\n5")).toThrow();
    const updated = applySongListToCard(baseCard, "", "", "", "ABBA — SOS\nB - T\nSolo\n");
    expect(updated.name).toBe("Test");
    expect(updated.cells[0].marked).toBe(true);
    expect(updated.cells[1].artist).toBe("B");
    expect(updated.cells[2].title).toBe("Solo");
    expect(updated.cells[3].title).toBe("");

    expect(exportDeckPayload([updated])[0].songs).toEqual(["ABBA — SOS", "B - T", "Solo", ""]);
    expect(exportDeckPayload([{ ...updated, cells: [null] }])[0].marks).toEqual([false]);

    await expect(encodeCardsToHash([])).rejects.toThrow();

    const hash = await encodeCardsToHash([updated]);
    expect(hash.startsWith("#cards=")).toBe(true);
    const decoded = await decodeCardsFromHash(hash);
    expect(decoded.cards[0].cells[0].title).toBe("SOS");

    const hashSongsOnly = await encodeCardsToHash([
      {
        name: "S",
        rows: 5,
        cols: 5,
        cells: [{ artist: "", title: "Track", raw: "Track", marked: true }],
      },
    ]);
    expect((await decodeCardsFromHash(hashSongsOnly)).cards[0].rows).toBe(5);

    expect(normalizeImportedCard(null)).toBeNull();
    expect(normalizeImportedCard({ name: "Bad" })).toBeNull();
    expect(normalizeImportedCard({ songs: ["A"], marks: [true] }).cells[0].marked).toBe(true);
    expect(normalizeImportedCard({ songs: [""], marks: [true] }).cells[0].marked).toBe(false);
    expect(normalizeImportedCard({ songs: [""] }).rows).toBe(4);
    expect(normalizeImportedCard({ cells: [{ artist: "K", title: "T", marked: true }] }).cells[0].marked).toBe(true);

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
