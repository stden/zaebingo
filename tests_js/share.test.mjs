import test from "node:test";
import assert from "node:assert/strict";
import {
  applySongListToCard,
  decodeCardsFromHash,
  encodeCardsToHash,
  parseSongList,
} from "../static/js/share.js";

test("parseSongList supports newlines, tabs, semicolons, and empty input", () => {
  assert.deepEqual(parseSongList(""), []);
  assert.deepEqual(parseSongList(null), []);
  assert.deepEqual(
    parseSongList("ABBA — Dancing Queen\r\nQueen - Radio Ga Ga\t\nКино — Группа крови;Свободно\n\n"),
    ["ABBA — Dancing Queen", "Queen - Radio Ga Ga", "", "Кино — Группа крови", "Свободно"]
  );
});

test("applySongListToCard preserves marks on unchanged songs, handles resizing, and rejects overflow", () => {
  const initial = {
    id: "c1",
    name: "Личная",
    rows: 2,
    cols: 2,
    customPattern: [0, 3],
    cells: [
      { artist: "ABBA", title: "Dancing Queen", raw: "ABBA — Dancing Queen", marked: true, is_free: false },
      { artist: "Queen", title: "Radio Ga Ga", raw: "Queen — Radio Ga Ga", marked: true, is_free: false },
      undefined,
      { artist: "", title: "FREE", raw: "FREE", marked: true, is_free: true },
    ],
  };

  // Same dimensions preserve unchanged mark + customPattern; changed cell resets mark; blank line creates empty cell
  const edited = applySongListToCard(
    initial,
    "Личная 2",
    2,
    2,
    "ABBA — Dancing Queen\nQueen - We Will Rock You\n\nСвободно"
  );
  assert.equal(edited.name, "Личная 2");
  assert.equal(edited.cells[0].marked, true);
  assert.equal(edited.cells[1].marked, false);
  assert.equal(edited.cells[1].title, "We Will Rock You");
  assert.equal(edited.cells[2].title, "");
  assert.equal(edited.cells[3].is_free, true);
  assert.deepEqual(edited.customPattern, [0, 3]);

  // Empty card name fallback + resizing clears customPattern + NaN rows fallback
  const noNameCard = { id: "c2", rows: 0, cols: 0, cells: [{ artist: "", title: "One", marked: true, is_free: false }] };
  const resized = applySongListToCard(noNameCard, "", "abc", "xyz", "One\nTwo");
  assert.equal(resized.name, "Карточка");
  assert.equal(resized.rows, 5);
  assert.equal(resized.cols, 5);
  assert.equal(resized.cells[0].marked, true);
  assert.deepEqual(resized.customPattern, []);

  // Throws when songs exceed grid capacity
  assert.throws(
    () => applySongListToCard(initial, "Small", 2, 2, "1\n2\n3\n4\n5"),
    /Песен больше, чем клеток/
  );
});

test("encodeCardsToHash and decodeCardsFromHash roundtrip and handle MCP schema", async () => {
  const deck = [
    {
      name: "Вечер",
      rows: 2,
      cols: 2,
      customPattern: [0, 3],
      cells: [
        { artist: "ABBA", title: "Dancing Queen", marked: true, is_free: false },
        { artist: "", title: "FREE", raw: "FREE", marked: true, is_free: true },
        { artist: "Кино", title: "Группа крови", marked: false, is_free: false },
        { artist: "", title: "", marked: false, is_free: false },
      ],
    },
  ];
  const hash = await encodeCardsToHash(deck);
  assert.ok(hash.startsWith("#cards="));

  const decoded = await decodeCardsFromHash(hash);
  assert.equal(decoded.cards.length, 1);
  assert.equal(decoded.cards[0].name, "Вечер");
  assert.equal(decoded.cards[0].cells[0].marked, true);
  assert.equal(decoded.cards[0].cells[1].is_free, true);
  assert.deepEqual(decoded.cards[0].customPattern, [0, 3]);

  // Compatibility with MCP payload containing `cells` array and missing `goal` / `name`
  const customPayload = [
    {
      rows: 2,
      cols: 2,
      cells: [{ artist: "Жуки", title: "Батарейка", marked: true }, { title: "Song B" }],
      customPattern: [0, 1, 99],
      goal: "diagonal",
    },
  ];
  const stream = new Blob([JSON.stringify(customPayload)]).stream().pipeThrough(new CompressionStream("gzip"));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  const hash2 = `#cards=${btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`;
  const dec2 = await decodeCardsFromHash(hash2);
  assert.equal(dec2.goal, "diagonal");
  assert.equal(dec2.cards[0].name, "Карточка");
  assert.deepEqual(dec2.cards[0].customPattern, [0, 1]);
});

test("encodeCardsToHash and decodeCardsFromHash enforce size and payload validations", async () => {
  await assert.rejects(() => encodeCardsToHash([]), /Нет карточек/);
  await assert.rejects(() => encodeCardsToHash(new Array(17).fill({})), /Нет карточек/);

  // Build > 48KB compressed payload using incompressible pseudo-random bytes encoded in strings
  let seed = 0x12345678;
  const rndStr = (len) => {
    let s = "";
    for (let i = 0; i < len; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      s += String.fromCharCode(33 + ((seed >>> 16) % 90));
    }
    return s;
  };
  const hugeDeck = Array.from({ length: 16 }, (_, idx) => ({
    name: `Card${idx}`,
    rows: 8,
    cols: 8,
    cells: Array.from({ length: 64 }, () => ({ artist: "", title: rndStr(75), marked: false, is_free: false })),
  }));
  await assert.rejects(() => encodeCardsToHash(hugeDeck), /Слишком большой размер/);

  await assert.rejects(() => decodeCardsFromHash(""), /Некорректная ссылка/);
  await assert.rejects(() => decodeCardsFromHash(`#cards=${"a".repeat(64001)}`), /Некорректная ссылка/);

  async function gzipHash(raw) {
    const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream("gzip"));
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return `#cards=${btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`;
  }

  // > 1MB decompressed bomb
  const bombHash = await gzipHash("a".repeat(1_100_000));
  await assert.rejects(() => decodeCardsFromHash(bombHash), /Слишком много данных/);
  // Non-array JSON
  const objHash = await gzipHash(JSON.stringify({ not: "array" }));
  await assert.rejects(() => decodeCardsFromHash(objHash), /Неверный формат/);
  // Array with only invalid entries
  const badHash = await gzipHash(JSON.stringify([null, { name: "bad" }]));
  await assert.rejects(() => decodeCardsFromHash(badHash), /Не удалось прочитать/);
});
