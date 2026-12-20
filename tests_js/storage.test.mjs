import test from "node:test";
import assert from "node:assert/strict";

// Install mock localStorage before dynamic import
const store = new Map();
let throwOnGet = false;
let throwOnSet = false;
globalThis.localStorage = {
  getItem(k) {
    if (throwOnGet) throw new Error("storage disabled");
    return store.has(k) ? store.get(k) : null;
  },
  setItem(k, v) {
    if (throwOnSet) throw new Error("quota exceeded");
    store.set(k, String(v));
  },
  removeItem(k) {
    if (throwOnSet) throw new Error("storage disabled");
    store.delete(k);
  },
};

const {
  DEMO_SONGS_5X5,
  buildDemoCells,
  createCard,
  createEmptyCell,
  getSavedPin,
  loadState,
  saveState,
  setSavedPin,
  upsertLibraryTrack,
} = await import("../static/js/storage.js");

test("createEmptyCell and createCard handle defaults, cells, and custom sizes", () => {
  const empty = createEmptyCell(false);
  assert.equal(empty.marked, false);
  assert.equal(empty.is_free, false);

  const free = createEmptyCell(true);
  assert.equal(free.title, "FREE");
  assert.equal(free.marked, true);

  const cardDefault = createCard("Личная", 5, 5);
  assert.equal(cardDefault.cells.length, 25);
  assert.equal(cardDefault.cells[12].is_free, true);
  assert.equal(cardDefault.cells[0].is_free, false);

  const cardCustom = createCard("Командная", 2, 2, [
    { artist: "ABBA", title: "SOS", already_marked: true },
    { is_free: true },
    { title: "One" },
    null,
  ]);
  assert.equal(cardCustom.cells[0].marked, true);
  assert.equal(cardCustom.cells[1].title, "FREE");
  assert.equal(cardCustom.cells[2].title, "One");
  assert.equal(cardCustom.cells[3].title, "");
});

test("buildDemoCells returns 25 demo cells with FREE center", () => {
  assert.equal(DEMO_SONGS_5X5.length, 25);
  const demo = buildDemoCells();
  assert.equal(demo.length, 25);
  assert.equal(demo[12].is_free, true);
  assert.equal(demo[0].artist, "Руки Вверх");
});

test("loadState and saveState handle empty, valid, corrupted, invalid cards, and quota errors", () => {
  store.clear();
  const s1 = loadState();
  assert.equal(s1.cards.length, 2);
  assert.equal(s1.activeCardId, s1.cards[0].id);

  // Corrupted JSON falls back cleanly
  store.set("zaebingo_state_v1", "{not-json");
  const sCorrupt = loadState();
  assert.equal(sCorrupt.cards.length, 2);

  // Invalid cards array falls back cleanly
  store.set("zaebingo_state_v1", JSON.stringify({ cards: [] }));
  assert.equal(loadState().cards.length, 2);

  // Valid state with missing activeCardId & missing arrays fixes defaults
  store.set(
    "zaebingo_state_v1",
    JSON.stringify({
      activeCardId: "missing-id",
      cards: [createCard("Round 1", 3, 3)],
      library: "bad",
      celebratedKeys: "bad",
    })
  );
  const sValid = loadState();
  assert.equal(sValid.activeCardId, sValid.cards[0].id);
  assert.deepEqual(sValid.library, []);
  assert.deepEqual(sValid.celebratedKeys, []);

  saveState(sValid);
  assert.ok(store.has("zaebingo_state_v1"));

  throwOnSet = true;
  saveState(sValid); // should not throw
  throwOnSet = false;
});

test("getSavedPin and setSavedPin handle set, clear, and errors", () => {
  store.clear();
  assert.equal(getSavedPin(), "");
  setSavedPin("424242");
  assert.equal(getSavedPin(), "424242");
  setSavedPin("");
  assert.equal(getSavedPin(), "");

  throwOnGet = true;
  assert.equal(getSavedPin(), "");
  throwOnGet = false;

  throwOnSet = true;
  setSavedPin("111111");
  throwOnSet = false;
});

test("upsertLibraryTrack updates existing tracks, deduplicates, and caps at 250", () => {
  const st = { library: [] };
  const first = upsertLibraryTrack(
    st,
    { artist: "ABBA", title: "Dancing Queen", lyrics: ["Line 1"], preview_url: "p1", cover_url: "c1" },
    1
  );
  first.favorite = true;

  // Empty/partial fields preserve existing lyrics/preview/cover & favorite
  const updated = upsertLibraryTrack(st, { artist: "abba", title: "dancing queen", lyrics: [] }, 2);
  assert.equal(st.library.length, 1);
  assert.equal(updated.favorite, true);
  assert.deepEqual(updated.lyrics, ["Line 1"]);
  assert.equal(updated.preview_url, "p1");
  assert.equal(updated.cover_url, "c1");
  assert.equal(updated.matchedCount, 2);

  // Add >250 tracks to exercise cap
  for (let i = 0; i < 255; i++) {
    upsertLibraryTrack(st, { artist: `A${i}`, title: `T${i}` }, 0);
  }
  assert.equal(st.library.length, 250);
  // Also cover empty artist/title key branch and overwrite branch
  const emptyEntry = upsertLibraryTrack(st, { lyrics: [], preview_url: "px" }, 0);
  assert.equal(emptyEntry.preview_url, "px");
  upsertLibraryTrack(st, { lyrics: ["L2"], cover_url: "cx" }, 1);
  assert.equal(st.library[0].cover_url, "cx");
});
