<script>
  let { store } = $props();
  const overlay = $derived(store.bingoOverlay);
</script>

{#if overlay}
  <div class="bingo-overlay" role="dialog" aria-modal="true" aria-label="Победа">
    <div class="bingo-card">
      <div class="bingo-spark">🎉</div>
      <h2 class="bingo-headline">{`${overlay.phrase}`}</h2>
      <div class="bingo-meta">{`${overlay.meta}`}</div>
      {#if overlay.extraWins.length > 0}
        <div class="bingo-extra-wins">
          {`Также собрано: ${overlay.extraWins.join(", ")}`}
        </div>
      {/if}
      <ul class="bingo-songs-list">
        {#each overlay.songs as line (line)}
          <li>{`${line}`}</li>
        {/each}
      </ul>
      <div class="bingo-actions">
        {#if overlay.nextSlotIndex >= 0}
          <button
            type="button"
            class="btn btn-primary full-w"
            onclick={() => store.claimPrizeForOverlay()}
          >
            {`🏆 Отметить приз выданным (осталось ${overlay.remaining})`}
          </button>
        {/if}
        <button
          type="button"
          class="btn btn-secondary full-w"
          onclick={() => {
            store.bingoOverlay = null;
          }}
        >
          Продолжить игру
        </button>
      </div>
    </div>
  </div>
{/if}
