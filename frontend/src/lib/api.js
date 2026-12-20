/**
 * HTTP API fetch, safe URL sanitization, track metadata links, and UI utility helpers.
 */

export class HttpError extends Error {
  /**
   * @param {string} message
   * @param {number} status
   */
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function vibrate(pattern) {
  try {
    if (navigator.vibrate) navigator.vibrate(pattern);
  } catch {
    // ignore
  }
}

export function escapeAttrUrl(url) {
  if (!url) return "";
  try {
    const u = new URL(url, window.location.origin);
    if (u.protocol === "https:" || u.protocol === "http:" || u.protocol === "data:") {
      return u.href;
    }
  } catch {
    // ignore invalid URL
  }
  return "";
}

export function formatTime(ts) {
  if (!ts) return "";
  return new Date(ts).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
}

export function trackKey(track) {
  return `${(track.artist || "").trim().toLowerCase()}::${(track.title || "").trim().toLowerCase()}`;
}

export function buildLinks(track) {
  if (track.links && typeof track.links === "object") return track.links;
  const q = encodeURIComponent(`${track.artist || ""} ${track.title || ""}`.trim());
  return {
    shazam: track.shazam_url || `https://www.shazam.com/search/${q}`,
    apple_music: track.apple_music_url || `https://music.apple.com/search?term=${q}`,
    spotify: `https://open.spotify.com/search/${q}`,
    youtube: `https://www.youtube.com/results?search_query=${q}`,
  };
}

export function batchMarkLabel(unmarked) {
  const cardIds = new Set(unmarked.map((m) => m.cardId));
  return cardIds.size === 2 && unmarked.length === 2
    ? "✓ Отметить на обеих"
    : `✓ Отметить на всех (${unmarked.length})`;
}

export async function apiFetch(url, pin, options = {}) {
  const headers = new Headers(options.headers || {});
  if (pin) headers.set("X-Access-Pin", pin);
  const resp = await fetch(url, { ...options, headers });
  if (resp.status === 401) {
    throw new HttpError("Требуется верный PIN-код доступа.", 401);
  }
  if (!resp.ok) {
    let detail = `Ошибка сервера (${resp.status})`;
    try {
      const data = await resp.json();
      if (data && data.detail) detail = data.detail;
    } catch {
      // ignore non-JSON body
    }
    throw new HttpError(detail, resp.status);
  }
  return resp.json();
}
