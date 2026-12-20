<script>
  import { cellCoord } from "../lib/matcher.js";
  import { cellTextKey } from "../lib/share.js";

  let { store } = $props();

  const card = $derived(store.activeCard);
  const linesView = $derived(
    store.evalRes.lines.map((line) => ({
      key: `${line.ruleKey}:${line.name}`,
      title: `${line.name} · «${line.call}»`,
      exhausted: line.exhausted,
      progressLabel: line.exhausted
        ? "🔒 Разыграно"
        : `${line.indices.length - line.missing.length}/${line.indices.length}`,
      missingText:
        line.missing.length === 0
          ? line.exhausted
            ? "Собрано (все призы уже выданы)"
            : `✅ Готово! Кричите «${line.call}»!`
          : `Осталось (${line.missing.length}): ${line.missing
              .map((idx) => {
                const coord = cellCoord(Math.floor(idx / card.cols), idx % card.cols);
                const song = cellTextKey(card.cells[idx]) || "пусто";
                return `[${coord}] ${song}`;
              })
              .join(", ")}`,
    }))
  );
</script>

<div class="modal-card modal-wide">
  <div class="modal-head">
    <h2>🔥 Ближайшие комбинации</h2>
    <button type="button" class="close-btn" aria-label="Закрыть" onclick={() => store.closeModal()}>✕</button>
  </div>

  <div class="modal-body">
    <p class="muted">{`Карточка «${card.name}» (${card.rows}×${card.cols}) — все комбинации активны одновременно`}</p>
    {#each linesView as line (line.key)}
      <div class={["closest-item", { exhausted: line.exhausted }]}>
        <div class="closest-head">
          <span>{`${line.title}`}</span>
          <span>{`${line.progressLabel}`}</span>
        </div>
        <div class="closest-missing">{`${line.missingText}`}</div>
      </div>
    {/each}
  </div>
</div>
