<script>
  import { cellCoord } from "../lib/matcher.js";

  let { store } = $props();

  function onFilePicked(e) {
    const file = e.currentTarget.files?.[0];
    e.currentTarget.value = "";
    if (file) store.handleScanFile(file);
  }

  function coordFor(idx) {
    const cols = store.scanReviewData.cols;
    return cellCoord(Math.floor(idx / cols), idx % cols);
  }
</script>

<div class="modal-card modal-wide">
  <div class="modal-head">
    <h2>📷 Сканировать карточку</h2>
    <button type="button" class="close-btn" aria-label="Закрыть" onclick={() => store.closeModal()}>✕</button>
  </div>

  <div class="modal-body">
    {#if store.scanStep === "pick"}
      <p class="muted">
        Сфотографируйте бумажную карточку ЗаеБинго целиком — ИИ переведёт сетку песен в интерактивный бланк.
      </p>
      <label class="field-row">
        <span>Размер сетки</span>
        <select bind:value={store.scanGridHint} class="select-input">
          <option value="auto">Авто (ИИ определит 4×9 / 5×5)</option>
          <option value="4x9">4 × 9 (Личная, 36 клеток)</option>
          <option value="5x5">5 × 5 (Командная, 25 клеток)</option>
          <option value="4x5">4 × 5 (20 клеток)</option>
          <option value="3x3">3 × 3 (9 клеток)</option>
        </select>
      </label>

      <div class="scan-pick-buttons">
        <label class="btn btn-primary file-btn">
          <span>📷 Камера</span>
          <input type="file" accept="image/*" capture="environment" class="hidden" onchange={onFilePicked} />
        </label>
        <label class="btn btn-secondary file-btn">
          <span>🖼️ Галерея</span>
          <input type="file" accept="image/*" class="hidden" onchange={onFilePicked} />
        </label>
      </div>
    {:else if store.scanStep === "loading"}
      <div class="scan-loading">
        <div class="spinner"></div>
        <p>Распознаю песни с фото карточки...</p>
      </div>
    {:else if store.scanReviewData}
      <div class="review-meta">
        <span>{`Найдено поле: ${store.scanReviewData.rows}×${store.scanReviewData.cols}`}</span>
        <span>{`Уверенность: ${store.scanReviewData.confidence || "high"}`}</span>
      </div>
      <label class="field-row">
        <span>Название карточки</span>
        <input type="text" class="text-input" maxlength="32" bind:value={store.scanCardName} />
      </label>

      <div
        class="scan-review-grid"
        style={`--cols:${store.scanReviewData.cols}`}
      >
        {#each store.scanReviewData.cells as cell, idx (idx)}
          <div class="review-cell">
            <div class="review-cell-head">
              <span>{`${coordFor(idx)}`}</span>
              <span>{cell.already_marked ? "✓" : ""}</span>
            </div>
            <input type="text" bind:value={cell.title} placeholder="Название" />
            <input type="text" class="rv-artist" bind:value={cell.artist} placeholder="Исполнитель" />
          </div>
        {/each}
      </div>

      <div class="modal-actions wrap">
        <button type="button" class="btn btn-secondary" onclick={() => store.saveScannedCard(true)}>
          Заменить текущую
        </button>
        <button type="button" class="btn btn-primary" onclick={() => store.saveScannedCard(false)}>
          Добавить новой
        </button>
      </div>
    {/if}
  </div>
</div>
