<script>
  import { CENTER_4X9_INDICES, CROSS_5X5_INDICES, isTeamCard } from "../lib/bingo.js";
  import { cellCoord } from "../lib/matcher.js";

  let { store } = $props();

  const card = $derived(store.activeCard);
  const res = $derived(store.evalRes);
  const hasSearch = $derived(Boolean(store.searchQuery));

  const cellsView = $derived.by(() => {
    const localIds = new Set(
      store.localMatches.filter((m) => m.cardId === card.id).map((m) => m.cellIndex)
    );
    const shazamIds = new Set(
      store.shazamMatches.filter((m) => m.cardId === card.id).map((m) => m.cellIndex)
    );
    const zoneSet = isTeamCard(card)
      ? new Set(CROSS_5X5_INDICES)
      : card.rows === 4 && card.cols === 9
        ? new Set(CENTER_4X9_INDICES)
        : new Set();

    return card.cells.map((cell, idx) => {
      const row = Math.floor(idx / card.cols);
      const col = idx % card.cols;
      const isMatch = localIds.has(idx);
      const winning = res.winningCells.has(idx);
      return {
        idx,
        coord: cellCoord(row, col),
        empty: !cell.title && !cell.artist && !cell.is_free,
        officialZone: zoneSet.has(idx),
        isFree: cell.is_free,
        marked: !cell.is_free && cell.marked,
        winning,
        hot: !winning && res.hotCells.has(idx),
        isMatch,
        isShazam: shazamIds.has(idx),
        dimmed: hasSearch && !isMatch,
        titleText: cell.is_free ? "FREE" : cell.title || "пусто",
        artistText: cell.artist,
      };
    });
  });

  function onCellClick(idx) {
    if (store.editMode) {
      store.openCellEditor(card.id, idx);
    } else {
      store.toggleCellMark(card.id, idx);
    }
  }
</script>

<div class="bingo-grid-wrap">
  <div
    class={["bingo-grid", { "grid-wide": card.cols > 6 }]}
    style={`--cols:${card.cols};--rows:${card.rows}`}
  >
    {#each cellsView as item (item.idx)}
      <button
        type="button"
        class={[
          "cell",
          {
            empty: item.empty,
            "official-zone": item.officialZone,
            free: item.isFree,
            marked: item.marked,
            winning: item.winning,
            hot: item.hot,
            "search-match": item.isMatch,
            "shazam-match": item.isShazam,
            dimmed: item.dimmed,
            "edit-mode": store.editMode,
          },
        ]}
        onclick={() => onCellClick(item.idx)}
      >
        <span class="cell-coord">{`${item.coord}`}</span>
        <span class="cell-title">{`${item.titleText}`}</span>
        {#if item.artistText}
          <span class="cell-artist">{`${item.artistText}`}</span>
        {/if}
      </button>
    {/each}
  </div>
</div>
