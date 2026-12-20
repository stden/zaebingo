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
      <ul class="bingo-songs-list">
        {#each overlay.songs as line (line)}
          <li>{`${line}`}</li>
        {/each}
      </ul>
      <button
        type="button"
        class="btn btn-primary full-w"
        onclick={() => {
          store.bingoOverlay = null;
        }}
      >
        Супер! Продолжить игру
      </button>
    </div>
  </div>
{/if}
