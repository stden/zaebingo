<script>
  import { batchMarkLabel, escapeAttrUrl } from "../lib/api.js";

  let { store } = $props();

  const banner = $derived.by(() => {
    const track = store.shazamTrack;
    if (!track) return null;
    const matches = store.shazamMatches;
    return {
      track,
      matches,
      unmarked: store.unmarkedShazam,
      coverSrc: escapeAttrUrl(track.cover_url),
      isFav: store.isFavorite(track),
      hasMatch: matches.length > 0,
      matchChips: matches.map((m) => {
        const targetCard = store.game.cards.find((c) => c.id === m.cardId);
        const markedNow = Boolean(targetCard && targetCard.cells[m.cellIndex].marked);
        return {
          ...m,
          key: `${m.cardId}:${m.cellIndex}`,
          markedNow,
          label: `${markedNow ? "✓ " : ""}${m.cardName} [${m.coord}]`,
        };
      }),
    };
  });
</script>

{#if banner}
  <section class="shazam-banner" aria-label="Результат Shazam">
    <div class="sb-top">
      {#if banner.coverSrc}
        <img class="sb-cover" src={banner.coverSrc} alt="" />
      {/if}
      <div class="sb-meta">
        <div class="sb-title">{`${banner.track.title}`}</div>
        <div class="sb-artist">{`${banner.track.artist || ""}`}</div>
        <div class={["sb-match-summary", { miss: !banner.hasMatch }]}>
          {banner.hasMatch
            ? `Совпадений на карточках: ${banner.matches.length}`
            : "На ваших карточках пока не найдено"}
        </div>
      </div>
      <button
        type="button"
        class="close-btn"
        aria-label="Скрыть Shazam"
        onclick={() => {
          store.shazamTrack = null;
        }}
      >
        ✕
      </button>
    </div>

    <div class="sb-actions">
      <button
        type="button"
        class="mini-btn cyan"
        onclick={() => store.openTrackDrawer(banner.track)}
      >
        Подробнее
      </button>
      <button
        type="button"
        class={["mini-btn", { active: banner.isFav }]}
        onclick={() => store.toggleFavorite(banner.track)}
      >
        {banner.isFav ? "★ В избранном" : "☆ В избранное"}
      </button>
      <button
        type="button"
        class="mini-btn"
        onclick={() => store.openTrackDrawer(banner.track, { scrollToLyrics: true })}
      >
        Текст
      </button>
    </div>

    {#if banner.hasMatch}
      <div class="sb-matches-list">
        {#each banner.matchChips as m (m.key)}
          <button
            type="button"
            class={["match-chip", { marked: m.markedNow }]}
            onclick={() => {
              store.selectCard(m.cardId);
              store.toggleCellMark(m.cardId, m.cellIndex, true);
            }}
          >
            {`${m.label}`}
          </button>
        {/each}
      </div>
      {#if banner.unmarked.length > 0}
        <button
          type="button"
          class="btn btn-primary batch-mark-btn"
          onclick={() => store.applyBatchMark(banner.unmarked)}
        >
          {`${batchMarkLabel(banner.unmarked)}`}
        </button>
      {/if}
    {/if}
  </section>
{/if}
