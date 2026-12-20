<script>
  import { cellCoord } from "../lib/matcher.js";

  let { store } = $props();

  const card = $derived(store.activeCard);
  const linesView = $derived(
    store.evalRes.lines.map((line) => ({
      name: line.name,
      progressLabel: `${line.indices.length - line.missing.length}/${line.indices.length}`,
      missingText:
        line.missing.length === 0
          ? "✅ Готово!"
          : `Осталось (${line.missing.length}): ${line.missing
              .map((idx) => {
                const cell = card.cells[idx];
                const coord = cellCoord(Math.floor(idx / card.cols), idx % card.cols);
                const song = cell && cell.title ? cell.title : "пусто";
                return `[${coord}] ${song}`;
              })
              .join(", ")}`,
    }))
  );
</script>

<div class="modal-card">
  <div class="modal-head">
    <h2>🔥 Ближайшие комбинации</h2>
    <button type="button" class="close-btn" aria-label="Закрыть" onclick={() => store.closeModal()}>✕</button>
  </div>

  <div class="modal-body">
    <p class="muted">{`Карточка «${card.name}» (${card.rows}×${card.cols})`}</p>
    {#each linesView as line (line.name)}
      <div class="closest-item">
        <div class="closest-head">
          <span>{`${line.name}`}</span>
          <span>{`${line.progressLabel}`}</span>
        </div>
        <div class="closest-missing">{`${line.missingText}`}</div>
      </div>
    {/each}
  </div>
</div>
