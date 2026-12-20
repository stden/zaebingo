/**
 * Bilingual Russian/Latin normalization, transliteration, and fuzzy song matching.
 * Mirrors backend/matcher.py.
 */

const CYR_TO_LAT = {
  "а": "a", "б": "b", "в": "v", "г": "g", "д": "d", "е": "e", "ё": "e",
  "ж": "zh", "з": "z", "и": "i", "й": "y", "к": "k", "л": "l", "м": "m",
  "н": "n", "о": "o", "п": "p", "р": "r", "с": "s", "т": "t", "у": "u",
  "ф": "f", "х": "h", "ц": "ts", "ч": "ch", "ш": "sh", "щ": "shch",
  "ъ": "", "ы": "y", "ь": "", "э": "e", "ю": "yu", "я": "ya",
};

const NOISE_PATTERNS = [
  /\((?:[^)]*(?:feat\.?|ft\.?|featuring|remix|mix|edit|version|live|remaster|acoustic|instrumental|mono|stereo|explicit|clean|bonus|deluxe|radio|extended|original|club|vip|sped\s*up|slowed)[^)]*)\)/gi,
  /\[(?:[^\]]*(?:feat\.?|ft\.?|featuring|remix|mix|edit|version|live|remaster|acoustic|instrumental|explicit|clean|bonus|radio|extended|original)[^\]]*)\]/gi,
  /\s+(?:feat\.?|ft\.?|featuring)\s+.*$/gi,
  /\s+-\s*(?:radio\s*edit|remaster(?:ed)?|live|acoustic|extended\s*mix|original\s*mix|club\s*mix|remix).*$/gi,
];

export function transliterate(text) {
  let out = "";
  for (const ch of text) {
    out += Object.prototype.hasOwnProperty.call(CYR_TO_LAT, ch) ? CYR_TO_LAT[ch] : ch;
  }
  return out;
}

function foldLatin(text) {
  return text
    .replaceAll("kh", "h")
    .replaceAll("sch", "shch")
    .replaceAll("ia", "ya")
    .replaceAll("iu", "yu")
    .replaceAll("ii", "i")
    .replaceAll("yy", "y")
    .replaceAll("j", "y")
    .replaceAll("w", "v")
    .replaceAll("c", "k");
}

export function normalizeText(raw) {
  if (!raw) return "";
  let s = String(raw).normalize("NFKC").toLowerCase().replaceAll("ё", "е");
  for (const pat of NOISE_PATTERNS) {
    pat.lastIndex = 0;
    s = s.replace(pat, " ");
  }
  s = s.replace(/[^\p{L}\p{N}\s]+/gu, " ");
  return s.replace(/\s+/g, " ").trim();
}

export function normalizePhonetic(raw) {
  const base = normalizeText(raw);
  if (!base) return "";
  return foldLatin(transliterate(base));
}

function tokenSet(s) {
  const set = new Set();
  for (const t of s.split(" ")) {
    if (t.length >= 2 || /^\d+$/.test(t)) set.add(t);
  }
  return set;
}

function levenshteinRatio(a, b) {
  if (!a.length && !b.length) return 1;
  if (!a.length || !b.length) return 0;
  const m = a.length;
  const n = b.length;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a[i - 1];
    for (let j = 1; j <= n; j++) {
      const cost = ca === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  const dist = prev[n];
  return 1 - dist / Math.max(m, n);
}

function pairScore(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;

  const [shortStr, longStr] = a.length <= b.length ? [a, b] : [b, a];
  if (shortStr.length >= 4 && (` ${longStr} `).includes(` ${shortStr} `)) {
    return Math.max(0.86, Math.min(0.97, 0.8 + 0.17 * (shortStr.length / longStr.length)));
  }
  if (shortStr.length >= 3 && longStr.includes(shortStr)) {
    const ratio = shortStr.length / longStr.length;
    return ratio >= 0.45 ? 0.78 + 0.16 * ratio : 0.58 + 0.2 * ratio;
  }

  const ta = tokenSet(a);
  const tb = tokenSet(b);
  let tokenScore = 0;
  if (ta.size && tb.size) {
    let inter = 0;
    for (const x of ta) if (tb.has(x)) inter++;
    if (inter > 0) {
      const union = ta.size + tb.size - inter;
      const jaccard = inter / union;
      const contain = inter / Math.min(ta.size, tb.size);
      tokenScore = 0.55 * contain + 0.45 * jaccard;
    } else {
      let prefixHits = 0;
      for (const x of ta) {
        if (x.length < 3) continue;
        for (const y of tb) {
          if (y.length >= 3 && (y.startsWith(x) || x.startsWith(y))) {
            prefixHits++;
            break;
          }
        }
      }
      if (prefixHits) {
        tokenScore = 0.45 * (prefixHits / Math.max(ta.size, tb.size));
      }
    }
  }

  const seq = levenshteinRatio(a, b);
  return Math.max(seq, tokenScore);
}

export function matchScore(queryTitle, queryArtist, cellTitle, cellArtist) {
  const qt = normalizePhonetic(queryTitle);
  const qa = normalizePhonetic(queryArtist);
  const ct = normalizePhonetic(cellTitle);
  const ca = normalizePhonetic(cellArtist);

  if (!(qt || qa) || !(ct || ca)) return 0;

  const qFull = [qa, qt].filter(Boolean).join(" ");
  const cFull = [ca, ct].filter(Boolean).join(" ");
  const cRev = [ct, ca].filter(Boolean).join(" ");
  const fullScore = Math.max(pairScore(qFull, cFull), pairScore(qFull, cRev));

  if (qt && qa && ct && ca) {
    const titleS = pairScore(qt, ct);
    const artistS = pairScore(qa, ca);
    const swapped = 0.55 * pairScore(qt, ca) + 0.45 * pairScore(qa, ct);
    if (titleS >= 0.72 && artistS >= 0.6) {
      return Math.min(1, Math.max(0.62 * titleS + 0.38 * artistS, fullScore));
    }
    if (titleS >= 0.88) {
      return Math.min(1, 0.72 * titleS + 0.28 * artistS);
    }
    if (swapped >= 0.82) return Math.min(1, swapped);
    if (artistS >= 0.8 && titleS < 0.45) {
      return Math.min(0.49, 0.55 * titleS + 0.25 * artistS);
    }
    return Math.min(1, Math.max(0.6 * titleS + 0.4 * artistS, fullScore * 0.9));
  }

  if (qt && qa && ct && !ca) {
    const tOnly = pairScore(qt, ct);
    const aOnly = pairScore(qa, ct);
    if (tOnly >= 0.78) return Math.min(1, Math.max(fullScore, 0.85 * tOnly + 0.15 * aOnly));
    return Math.min(1, Math.max(fullScore, tOnly * 0.92));
  }

  const qSingle = qt || qa;
  return Math.min(1, Math.max(fullScore, pairScore(qSingle, ct), pairScore(qSingle, ca)));
}

export function cellCoord(row, col) {
  const letters = "ABCDEFGH";
  return `${letters[col] || col + 1}${row + 1}`;
}

export function findMatchesAcrossCards(cards, queryTitle, queryArtist = "", threshold = 0.62) {
  const matches = [];
  for (const card of cards) {
    const cols = card.cols || 5;
    (card.cells || []).forEach((cell, idx) => {
      if (cell.is_free) return;
      const text = (cell.title || cell.raw || "").trim();
      const artist = (cell.artist || "").trim();
      if (!text && !artist) return;
      const score = matchScore(queryTitle, queryArtist, text, artist);
      if (score >= threshold) {
        const row = Math.floor(idx / cols);
        const col = idx % cols;
        matches.push({
          cardId: card.id,
          cardName: card.name,
          cellIndex: idx,
          row,
          col,
          coord: cellCoord(row, col),
          score,
          cell,
        });
      }
    });
  }
  matches.sort((a, b) => b.score - a.score);
  return matches;
}

export function searchCardsLocal(cards, query) {
  const qNorm = normalizePhonetic(query);
  if (!qNorm) return [];
  const matches = [];
  for (const card of cards) {
    const cols = card.cols || 5;
    (card.cells || []).forEach((cell, idx) => {
      if (cell.is_free) return;
      const text = (cell.title || cell.raw || "").trim();
      const artist = (cell.artist || "").trim();
      if (!text && !artist) return;
      const combined = normalizePhonetic(`${artist} ${text}`);
      let score = 0;
      if (combined.includes(qNorm)) {
        score = Math.min(1, 0.85 + 0.15 * (qNorm.length / Math.max(combined.length, 1)));
      } else {
        score = matchScore(query, "", text, artist);
      }
      if (score >= 0.56) {
        const row = Math.floor(idx / cols);
        const col = idx % cols;
        matches.push({
          cardId: card.id,
          cellIndex: idx,
          coord: cellCoord(row, col),
          score,
        });
      }
    });
  }
  matches.sort((a, b) => b.score - a.score);
  return matches;
}
