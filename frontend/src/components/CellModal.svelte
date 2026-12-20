<script>
  let { store } = $props();

  const ctx = $derived(store.editingCellCtx);
  const targetCell = $derived.by(() => {
    if (!ctx) return null;
    const card = store.game.cards.find((c) => c.id === ctx.cardId);
    return card ? card.cells[ctx.cellIndex] : null;
  });

  let title = $state("");
  let artist = $state("");
  let isFree = $state(false);
  let marked = $state(false);

  $effect(() => {
    if (targetCell) {
      title = targetCell.title;
      artist = targetCell.artist;
      isFree = Boolean(targetCell.is_free);
      marked = Boolean(targetCell.marked);
    }
  });
</script>

{#if targetCell}
  <div class="modal-card modal-narrow">
    <div class="modal-head">
      <h2>✏️ Клетка</h2>
      <button type="button" class="close-btn" aria-label="Закрыть" onclick={() => store.closeModal()}>✕</button>
    </div>

    <form
      class="modal-body"
      onsubmit={(e) => {
        e.preventDefault();
        store.saveCellEdit(title, artist, isFree, marked);
      }}
    >
      <label class="field-row">
        <span>Название песни</span>
        <input type="text" class="text-input" bind:value={title} />
      </label>
      <label class="field-row">
        <span>Исполнитель</span>
        <input type="text" class="text-input" bind:value={artist} />
      </label>
      <label class="toggle-row">
        <span>Отмечена</span>
        <input type="checkbox" bind:checked={marked} />
      </label>
      <label class="toggle-row">
        <span>Клетка FREE (бонус)</span>
        <input type="checkbox" bind:checked={isFree} />
      </label>
      <div class="modal-actions">
        <button type="button" class="btn btn-ghost" onclick={() => store.closeModal()}>
          Отмена
        </button>
        <button type="submit" class="btn btn-primary">Сохранить</button>
      </div>
    </form>
  </div>
{/if}
