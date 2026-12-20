<script>
  import { buildLinks, escapeAttrUrl } from "../lib/api.js";
  import { findActiveLyricIndex, parseSyncedLyrics } from "../lib/lyrics.js";

  let { store } = $props();

  const view = $derived.by(() => {
    const track = store.drawerTrack;
    if (!track) return null;
    const syncedLines = parseSyncedLyrics(track.synced_lyrics);
    const samePreview = Boolean(track.preview_url && store.playerState.url === track.preview_url);
    const activeLyricIdx =
      store.drawerKaraoke && syncedLines.length > 0 && samePreview
        ? findActiveLyricIndex(syncedLines, store.playerState.currentTime)
        : -1;
    return {
      track,
      coverSrc: escapeAttrUrl(track.cover_url),
      links: buildLinks(track),
      isFav: store.isFavorite(track),
      syncedLines,
      isPreviewCurrent: Boolean(samePreview && store.playerState.playing),
      previewPct: samePreview ? store.playerState.progress : 0,
      activeLyricIdx,
      tagsLine: [track.album, track.release_date, track.genre].filter(Boolean).join(" · "),
      lyrics: track.lyrics,
    };
  });
</script>

{#if view}
  <div class="modal-card modal-wide">
    <div class="modal-head">
      <h2>🎵 О песне</h2>
      <button type="button" class="close-btn" aria-label="Закрыть" onclick={() => store.closeModal()}>✕</button>
    </div>

    <div class="modal-body">
      <div class="track-hero">
        {#if view.coverSrc}
          <img class="track-hero-cover" src={view.coverSrc} alt="" />
        {/if}
        <div class="track-hero-meta">
          <h3>{`${view.track.title}`}</h3>
          <div class="artist">{`${view.track.artist || ""}`}</div>
          {#if view.tagsLine}
            <div class="tags">{`${view.tagsLine}`}</div>
          {/if}
        </div>
      </div>

      {#if view.track.preview_url}
        <div class="preview-player">
          <button
            type="button"
            class="btn btn-primary"
            onclick={() => store.togglePreview(view.track.preview_url)}
          >
            {view.isPreviewCurrent ? "⏸ Пауза" : "▶ 30с превью"}
          </button>
          <div class="preview-progress">
            <div class="preview-progress-bar" style={`width:${view.previewPct}%`}></div>
          </div>
        </div>
      {/if}

      <div class="links-row">
        <a class="ext-link" href={escapeAttrUrl(view.links.shazam)} target="_blank" rel="noopener noreferrer">
          Shazam
        </a>
        <a class="ext-link" href={escapeAttrUrl(view.links.apple_music)} target="_blank" rel="noopener noreferrer">
          Apple Music
        </a>
        <a class="ext-link" href={escapeAttrUrl(view.links.spotify)} target="_blank" rel="noopener noreferrer">
          Spotify
        </a>
        <a class="ext-link" href={escapeAttrUrl(view.links.youtube)} target="_blank" rel="noopener noreferrer">
          YouTube
        </a>
        <button
          type="button"
          class={["mini-btn", { active: view.isFav }]}
          onclick={() => store.toggleFavorite(view.track)}
        >
          {view.isFav ? "★ В избранном" : "☆ В избранное"}
        </button>
      </div>

      <div class="lyrics-header-row">
        <span class="section-label">Текст песни</span>
        {#if view.syncedLines.length > 0}
          <button
            type="button"
            class={["mini-btn", { cyan: store.drawerKaraoke }]}
            onclick={() => {
              store.drawerKaraoke = !store.drawerKaraoke;
            }}
          >
            {store.drawerKaraoke ? "Караоке: ВКЛ" : "Караоке: ВЫКЛ"}
          </button>
        {/if}
      </div>

      <div class="lyrics-box">
        {#if !store.drawerLyricsDone}
          <p class="muted">Загружаю текст...</p>
        {:else if store.drawerLyricsError}
          <p class="error-text">{`${store.drawerLyricsError}`}</p>
        {:else if view.syncedLines.length > 0 && store.drawerKaraoke}
          {#each view.syncedLines as line, idx (idx)}
            <div class={["lyric-line", { active: idx === view.activeLyricIdx }]}>
              {`${line.text}`}
            </div>
          {/each}
        {:else if view.lyrics.length > 0}
          {`${view.lyrics.join("\n")}`}
        {:else}
          <p class="muted">Текст для этого трека не найден.</p>
        {/if}
      </div>
    </div>
  </div>
{/if}
