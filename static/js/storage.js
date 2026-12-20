/**
 * LocalStorage persistence for cards, Shazam library, favorites, settings, and PIN.
 */

const STORAGE_KEY = "zaebingo_state_v1";
const PIN_KEY = "zaebingo_pin_v1";

export const DEMO_SONGS_5X5 = [
  ["Руки Вверх", "Крошка моя"],
  ["ABBA", "Dancing Queen"],
  ["Звери", "Районы-кварталы"],
  ["Queen", "Don't Stop Me Now"],
  ["Кино", "Группа крови"],
  ["Modern Talking", "You're My Heart, You're My Soul"],
  ["Тату", "Нас не догонят"],
  ["Rick Astley", "Never Gonna Give You Up"],
  ["МакSим", "Знаешь ли ты"],
  ["Dua Lipa", "Levitating"],
  ["Ленинград", "Экспонат"],
  ["Whitney Houston", "I Wanna Dance with Somebody"],
  ["FREE", ""],
  ["The Weeknd", "Blinding Lights"],
  ["Дискотека Авария", "Новогодняя"],
  ["Boney M.", "Rasputin"],
  ["Сектор Газа", "Лирика"],
  ["Lady Gaga", "Bad Romance"],
  ["Жуки", "Батарейка"],
  ["Britney Spears", "Toxic"],
  ["Иванушки Int.", "Тополиный пух"],
  ["A-ha", "Take On Me"],
  ["Zivert", "Life"],
  ["Backstreet Boys", "I Want It That Way"],
  ["Моргенштерн", "Cadillac"],
];

export function createEmptyCell(isFree = false) {
  return {
    artist: "",
    title: isFree ? "FREE" : "",
    raw: isFree ? "FREE" : "",
    marked: isFree,
    is_free: isFree,
  };
}

export function createCard(name, rows = 5, cols = 5, cells = null) {
  const total = rows * cols;
  const list = [];
  for (let i = 0; i < total; i++) {
    if (cells && cells[i]) {
      const c = cells[i];
      const isFree = Boolean(c.is_free);
      list.push({
        artist: String(c.artist || "").trim(),
        title: String(c.title || (isFree ? "FREE" : "")).trim(),
        raw: String(c.raw || "").trim(),
        marked: Boolean(c.marked || c.already_marked || isFree),
        is_free: isFree,
      });
    } else {
      const isCenter = rows === 5 && cols === 5 && i === 12;
      list.push(createEmptyCell(isCenter));
    }
  }
  return {
    id: `card_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    name,
    rows,
    cols,
    cells: list,
  };
}

export function buildDemoCells() {
  return DEMO_SONGS_5X5.map(([a, b], idx) => {
    if (a === "FREE") return createEmptyCell(true);
    return {
      artist: a,
      title: b,
      raw: `${a} — ${b}`,
      marked: idx === 12,
      is_free: false,
    };
  });
}

function defaultState() {
  return {
    activeCardId: null,
    cards: [
      createCard("Личная", 5, 5),
      createCard("Командная", 5, 5),
    ],
    pattern: "line",
    autoMark: false,
    autoIntervalSec: 12,
    library: [], // Array of shazamed tracks
    celebratedKeys: [],
  };
}

export function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      const s = defaultState();
      s.activeCardId = s.cards[0].id;
      return s;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.cards) || parsed.cards.length === 0) {
      const s = defaultState();
      s.activeCardId = s.cards[0].id;
      return s;
    }
    const s = {
      ...defaultState(),
      ...parsed,
      library: Array.isArray(parsed.library) ? parsed.library : [],
      celebratedKeys: Array.isArray(parsed.celebratedKeys) ? parsed.celebratedKeys : [],
    };
    if (!s.cards.some((c) => c.id === s.activeCardId)) {
      s.activeCardId = s.cards[0].id;
    }
    return s;
  } catch {
    const s = defaultState();
    s.activeCardId = s.cards[0].id;
    return s;
  }
}

export function saveState(state) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors gracefully
  }
}

export function getSavedPin() {
  try {
    return localStorage.getItem(PIN_KEY) || "";
  } catch {
    return "";
  }
}

export function setSavedPin(pin) {
  try {
    if (pin) localStorage.setItem(PIN_KEY, pin);
    else localStorage.removeItem(PIN_KEY);
  } catch {
    // ignore
  }
}

export function upsertLibraryTrack(state, track, matchedCount = 0) {
  const key = `${(track.artist || "").toLowerCase()}::${(track.title || "").toLowerCase()}`;
  const existingIdx = state.library.findIndex(
    (item) => `${(item.artist || "").toLowerCase()}::${(item.title || "").toLowerCase()}` === key
  );
  const now = Date.now();
  if (existingIdx >= 0) {
    const prev = state.library[existingIdx];
    const updated = {
      ...prev,
      ...track,
      lyrics: (track.lyrics && track.lyrics.length ? track.lyrics : prev.lyrics) || [],
      preview_url: track.preview_url || prev.preview_url || null,
      cover_url: track.cover_url || prev.cover_url || null,
      favorite: Boolean(prev.favorite),
      timestamp: now,
      matchedCount,
    };
    state.library.splice(existingIdx, 1);
    state.library.unshift(updated);
    return updated;
  }
  const entry = {
    ...track,
    id: `trk_${now}_${Math.random().toString(36).slice(2, 6)}`,
    favorite: false,
    timestamp: now,
    matchedCount,
  };
  state.library.unshift(entry);
  if (state.library.length > 250) {
    state.library = state.library.slice(0, 250);
  }
  return entry;
}
