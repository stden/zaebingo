import { describe, expect, test } from "vitest";
import { evaluateCard, getPrizeLedger } from "../../src/lib/bingo.js";
import { findMatchesAcrossCards, matchScore, searchCardsLocal } from "../../src/lib/matcher.js";
import {
  applySongListToCard,
  decodeCardsFromHash,
  encodeCardsToHash,
  exportDeckPayload,
  normalizeImportedCard,
  parseSongList,
} from "../../src/lib/share.js";
import { findActiveLyricIndex, parseSyncedLyrics } from "../../src/lib/lyrics.js";
import { buildPdfFromJpegs } from "../../src/lib/pdf.js";
import { createCard } from "../../src/lib/storage.js";

const SAMPLE_SONGS = [
  "ABBA — Dancing Queen",
  "Queen — Bohemian Rhapsody",
  "Кино — Группа крови",
  "A-ha — Take On Me",
  "Звери — Районы-кварталы",
  "Michael Jackson — Billie Jean",
  "Daft Punk — Get Lucky",
  "Руки Вверх — 18 мне уже",
  "The Weeknd — Blinding Lights",
  "Мумий Тролль — Владивосток 2000",
];

function makeCard(idx, rows, cols, markEvery = 3) {
  const card = createCard(`Sheet ${idx}`, rows, cols);
  const size = rows * cols;
  for (let i = 0; i < size; i++) {
    const base = SAMPLE_SONGS[(i + idx) % SAMPLE_SONGS.length];
    const [artist, title] = base.split(" — ");
    card.cells[i] = {
      artist,
      title: `${title} ${i}`,
      raw: `${artist} — ${title} ${i}`,
      marked: markEvery > 0 && i % markEvery === 0,
    };
  }
  return card;
}

const card4x9Sparse = makeCard(0, 4, 9, 9);
const card4x9Mid = makeCard(1, 4, 9, 2);
const card4x9NearWin = makeCard(2, 4, 9, 1);
card4x9NearWin.cells[35].marked = false;

const card5x5Team = makeCard(3, 5, 5, 2);
const deck2 = [card4x9Mid, card5x5Team];
const deck16 = Array.from({ length: 16 }, (_, i) => (i % 2 === 0 ? makeCard(i, 4, 9, 3) : makeCard(i, 5, 5, 3)));
const prizeMarks = [true, true, false, false, true, false, false, false, false, false, true, false, false];

const songListText = Array.from({ length: 36 }, (_, i) => `${i + 1}. ${SAMPLE_SONGS[i % SAMPLE_SONGS.length]} #${i}`).join("\n");
const deck16Payload = exportDeckPayload(deck16);
const encoded2Hash = await encodeCardsToHash(deck2);

const lrcText = Array.from({ length: 120 }, (_, i) => {
  const sec = i * 2;
  const mm = String(Math.floor(sec / 60)).padStart(2, "0");
  const ss = String(sec % 60).padStart(2, "0");
  return `[${mm}:${ss}.00] Строка песни номер ${i + 1}`;
}).join("\n");
const parsedLrc = parseSyncedLyrics(lrcText);

const fakeJpeg = new Uint8Array(2048);
fakeJpeg[0] = 0xff;
fakeJpeg[1] = 0xd8;
fakeJpeg[fakeJpeg.length - 2] = 0xff;
fakeJpeg[fakeJpeg.length - 1] = 0xd9;

const pages2 = [
  { jpegBytes: fakeJpeg, imgWidth: 1754, imgHeight: 1240, pageWidthPt: 841.89, pageHeightPt: 595.28 },
  { jpegBytes: fakeJpeg, imgWidth: 1240, imgHeight: 1754, pageWidthPt: 595.28, pageHeightPt: 841.89 },
];
const pages16 = Array.from({ length: 16 }, (_, i) => pages2[i % 2]);

describe("bingo benchmarks", () => {
  test("evaluateCard scaling", async ({ bench }) => {
    const res = await bench.compare(
      bench("4x9 sparse", () => {
        evaluateCard(card4x9Sparse, prizeMarks);
      }),
      bench("4x9 near-win", () => {
        evaluateCard(card4x9NearWin, prizeMarks);
      }),
      bench("5x5 team", () => {
        evaluateCard(card5x5Team, prizeMarks);
      }),
      bench("16-card deck + getPrizeLedger", () => {
        const ledger = getPrizeLedger(prizeMarks);
        for (const card of deck16) {
          evaluateCard(card, prizeMarks);
        }
        return ledger.totalRemaining;
      }),
      { time: 300 }
    );
    expect(res.get("5x5 team")).toBeFasterThan(res.get("16-card deck + getPrizeLedger"));
  });
});

describe("matcher benchmarks", () => {
  test("matchScore and deck search scaling", async ({ bench }) => {
    const res = await bench.compare(
      bench("matchScore exact + translit + fuzzy", () => {
        matchScore("Dancing Queen", "ABBA", "Dancing Queen", "ABBA");
        matchScore("Дэнсинг Квин", "АББА", "Dancing Queen", "ABBA");
        matchScore("Группа крове", "Кино", "Группа крови", "Кино");
      }),
      bench("findMatchesAcrossCards 2 cards (61 cells)", () => {
        findMatchesAcrossCards(deck2, "Dancing Queen", "ABBA", 0.62);
      }),
      bench("findMatchesAcrossCards 16 cards (488 cells)", () => {
        findMatchesAcrossCards(deck16, "Dancing Queen", "ABBA", 0.62);
      }),
      bench("searchCardsLocal 16 cards (488 cells)", () => {
        searchCardsLocal(deck16, "владивосток");
      }),
      { time: 300 }
    );
    expect(res.get("findMatchesAcrossCards 2 cards (61 cells)")).toBeFasterThan(
      res.get("findMatchesAcrossCards 16 cards (488 cells)")
    );
  });
});

describe("share benchmarks", () => {
  test("song list, normalize, and gzip hash roundtrip", async ({ bench }) => {
    await bench.compare(
      bench("parseSongList + applySongListToCard (36 songs)", () => {
        const parsed = parseSongList(songListText);
        applySongListToCard(card4x9Sparse, "Bench", 4, 9, songListText);
        return parsed.length;
      }),
      bench("exportDeckPayload + normalizeImportedCard (16 cards)", () => {
        const payload = exportDeckPayload(deck16);
        for (const item of payload) {
          normalizeImportedCard(item);
        }
        return deck16Payload.length;
      }),
      bench("encodeCardsToHash + decodeCardsFromHash (2 cards)", async () => {
        const hash = await encodeCardsToHash(deck2);
        await decodeCardsFromHash(hash);
        return encoded2Hash.length;
      }),
      { time: 300 }
    );
  });
});

describe("lyrics benchmarks", () => {
  test("parseSyncedLyrics and findActiveLyricIndex", async ({ bench }) => {
    await bench.compare(
      bench("parseSyncedLyrics (120 lines)", () => {
        parseSyncedLyrics(lrcText);
      }),
      bench("findActiveLyricIndex (120 lines, 5 lookups)", () => {
        for (const t of [0, 42.5, 118.2, 199.9, 250]) {
          findActiveLyricIndex(parsedLrc, t);
        }
      }),
      { time: 300 }
    );
  });
});

describe("pdf benchmarks", () => {
  test("buildPdfFromJpegs scaling", async ({ bench }) => {
    const res = await bench.compare(
      bench("buildPdfFromJpegs (2 pages)", () => {
        buildPdfFromJpegs(pages2);
      }),
      bench("buildPdfFromJpegs (16 pages)", () => {
        buildPdfFromJpegs(pages16);
      }),
      { time: 300 }
    );
    expect(res.get("buildPdfFromJpegs (2 pages)")).toBeFasterThan(res.get("buildPdfFromJpegs (16 pages)"));
  });
});
