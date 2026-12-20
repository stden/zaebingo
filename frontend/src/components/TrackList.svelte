<script>
  import { escapeAttrUrl, formatTime, trackKey } from "../lib/api.js";

  let { items, store, emptyText, showTime = false, onFindCards } = $props();

  const rows = $derived(
    items.map((item, idx) => {
      const timeLabel = showTime && item.timestamp ? formatTime(item.timestamp) : "";
      return {
        key: `${trackKey(item)}:${idx}`,
        item,
        cover: escapeAttrUrl(item.cover_url),
        fav: store.isFavorite(item),
        onCard: item.matchedCount > 0,
        subLine: [item.artist, item.album, timeLabel].filter(Boolean).join(" · "),
      };
    })
  );
</script>

<div class="track-list">
  {#if rows.length === 0}
    <p class="muted">{`${emptyText}`}</p>
  {:else}
    {#each rows as row (row.key)}
      <div class={["track-item", { "on-card": row.onCard }]}>
        {#if row.cover}
          <img class="track-cover" src={row.cover} alt="" />
        {/if}
        <div class="track-info">
          <div class="track-title">{`${row.item.title}`}</div>
          <div class="track-sub">{`${row.subLine}`}</div>
          {#if row.item.lyrics_snippet}
            <div class="track-snippet">{`${row.item.lyrics_snippet}`}</div>
          {/if}
        </div>
        <div class="track-item-actions">
          <button type="button" class="mini-btn" onclick={() => store.openTrackDrawer(row.item)}>
            Инфо
          </button>
          <button type="button" class="mini-btn cyan" onclick={() => onFindCards(row.item)}>
            На карточках
          </button>
          {#if showTime}
            <button
              type="button"
              class={["mini-btn", { active: row.fav }]}
              onclick={() => store.toggleFavorite(row.item)}
            >
              {row.fav ? "★" : "☆"}
            </button>
          {/if}
        </div>
      </div>
    {/each}
  {/if}
</div>
