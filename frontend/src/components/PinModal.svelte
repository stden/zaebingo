<script>
  let { store } = $props();
</script>

<div class="modal-card modal-narrow">
  <div class="modal-head">
    <h2>🔒 Введите PIN-код</h2>
    <button type="button" class="close-btn" aria-label="Закрыть" onclick={() => store.closeModal()}>✕</button>
  </div>

  <form
    class="modal-body"
    onsubmit={(e) => {
      e.preventDefault();
      store.submitPin();
    }}
  >
    <p class="muted">PIN нужен для Shazam, OCR-сканирования фото и облачной синхронизации с PostgreSQL.</p>
    <input
      type="password"
      class="text-input pin-input"
      inputmode="numeric"
      maxlength="16"
      placeholder="••••"
      bind:value={store.pinInput}
    />
    {#if store.pinError}
      <div class="error-text">{`${store.pinError}`}</div>
    {/if}
    <button type="submit" class="btn btn-primary full-w">Подтвердить</button>
  </form>
</div>
