import test from "node:test";
import assert from "node:assert/strict";
import {
  cellCoord,
  findMatchesAcrossCards,
  matchScore,
  normalizePhonetic,
  normalizeText,
  searchCardsLocal,
  transliterate,
} from "../static/js/matcher.js";

test("transliterate converts Cyrillic to Latin", () => {
  assert.equal(transliterate("руки вверх"), "ruki vverh");
  assert.equal(transliterate("щедро"), "shchedro");
});

test("normalizeText strips feat/remix/punctuation and folds ё", () => {
  assert.equal(normalizeText("Blinding Lights (Radio Edit)"), "blinding lights");
  assert.equal(normalizeText("Крошка моя (feat. DJ Groove) [Remix]"), "крошка моя");
  assert.equal(normalizeText("Ёлка — Прованс"), "елка прованс");
  assert.equal(normalizeText(""), "");
});

test("matchScore handles exact, translit, swapped, single-field, and false positives", () => {
  assert.ok(matchScore("Крошка моя", "Руки Вверх", "Kroshka Moya", "Ruki Vverh") >= 0.9);
  assert.ok(matchScore("Знаешь ли ты", "MakSim", "Знаешь ли ты", "МакSим") >= 0.9);
  assert.ok(matchScore("Dancing Queen", "ABBA", "ABBA", "Dancing Queen") >= 0.85);
  assert.ok(matchScore("Тополиный пух", "Иванушки", "Тополиный пух", "") >= 0.85);
  assert.ok(matchScore("Чужие губы", "Руки Вверх", "Крошка моя", "Руки Вверх") < 0.55);
  assert.ok(matchScore("Yesterday", "Adele", "Yesterday", "The Beatles") >= 0.65);
  assert.ok(matchScore("Hello", "Adele", "Completely Other", "") < 0.5);
  assert.ok(matchScore("queen", "", "dancingqueenforever", "") > 0.5);
  assert.ok(matchScore("бат", "", "батарейка", "") > 0.5);
  assert.ok(matchScore("музыкант наш", "", "музыканты наши", "") > 0.3);
  assert.equal(matchScore("", "", "Song", "Artist"), 0);
  assert.equal(normalizePhonetic("Щука"), normalizePhonetic("Shchuka"));
});

test("cellCoord maps indices to chess-like coordinates", () => {
  assert.equal(cellCoord(0, 0), "A1");
  assert.equal(cellCoord(2, 4), "E3");
  assert.equal(cellCoord(0, 9), "101");
});

test("findMatchesAcrossCards skips FREE cells and finds matches across cards", () => {
  const cards = [
    {
      id: "c1",
      name: "Личная",
      cols: 2,
      cells: [
        { title: "FREE", artist: "", is_free: true },
        { title: "Крошка моя", artist: "Руки Вверх", is_free: false },
      ],
    },
    {
      id: "c2",
      name: "Командная",
      cols: 2,
      cells: [
        { title: "Dancing Queen", artist: "ABBA", is_free: false },
        { title: "Kroshka Moya", artist: "Ruki Vverkh", is_free: false },
      ],
    },
  ];
  const hits = findMatchesAcrossCards(cards, "Крошка моя", "Руки Вверх", 0.65);
  assert.equal(hits.length, 2);
  assert.deepEqual(
    hits.map((h) => `${h.cardId}:${h.coord}`).sort(),
    ["c1:B1", "c2:B1"]
  );
});

test("searchCardsLocal matches partial query across cards", () => {
  const cards = [
    {
      id: "c1",
      name: "Личная",
      cols: 2,
      cells: [
        { title: "Dancing Queen", artist: "ABBA", is_free: false },
        { title: "Батарейка", artist: "Жуки", is_free: false },
      ],
    },
  ];
  assert.equal(searchCardsLocal(cards, "").length, 0);
  const res = searchCardsLocal(cards, "батар");
  assert.equal(res.length, 1);
  assert.equal(res[0].coord, "B1");

  const multi = searchCardsLocal(
    [
      {
        id: "c2",
        name: "Дека 2",
        cols: 2,
        cells: [
          { title: "Queen", artist: "ABBA", is_free: false },
          { title: "Dancing Queen", artist: "ABBA", is_free: false },
        ],
      },
    ],
    "queen"
  );
  assert.equal(multi.length, 2);
  assert.equal(multi[0].coord, "A1");
});
