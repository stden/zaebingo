<script>
  import { cellTextKey } from "../lib/share.js";

  let { store } = $props();

  const card = $derived(store.activeCard);
  let nameInput = $state("");
  let rowsInput = $state("4");
  let colsInput = $state("9");
  let bulkText = $state("");
  let importJsonText = $state("");

  $effect(() => {
    nameInput = card.name;
    rowsInput = String(card.rows);
    colsInput = String(card.cols);
    bulkText = card.cells.map((c) => cellTextKey(c)).join("\n");
  });

  function applyPresetDimensions(presetName, r, c) {
    nameInput = presetName;
    rowsInput = String(r);
    colsInput = String(c);
    store.updateCardMeta(presetName, r, c);
  }

  async function copyCardJson() {
    try {
      await navigator.clipboard.writeText(JSON.stringify(card, null, 2));
      store.showToast("JSON карточки скопирован!");
    } catch {
      store.showToast("Не удалось скопировать JSON.");
    }
  }
</script>

<div class="modal-card modal-wide">
  <div class="modal-head">
    <h2>⚙️ Настройки карточки и PDF</h2>
    <button type="button" class="close-btn" aria-label="Закрыть" onclick={() => store.closeModal()}>✕</button>
  </div>

  <div class="modal-body">
    <div class="section-label">Официальные форматы ЗаеБинго</div>
    <div class="preset-row">
      <button
        type="button"
        class="btn btn-secondary"
        onclick={() => applyPresetDimensions("Личная 4×9", 4, 9)}
      >
        🎫 Личная 4×9
      </button>
      <button
        type="button"
        class="btn btn-secondary"
        onclick={() => applyPresetDimensions("Командная 5×5", 5, 5)}
      >
        👥 Командная 5×5
      </button>
      <button type="button" class="btn btn-ghost" onclick={() => store.loadDemoIntoActiveCard()}>
        ✨ Демо-песни
      </button>
    </div>

    <form
      onsubmit={(e) => {
        e.preventDefault();
        store.updateCardMeta(nameInput, rowsInput, colsInput);
      }}
    >
      <div class="field-row">
        <span>Название и размер сетки (строк × столбцов)</span>
        <input type="text" class="text-input" maxlength="32" bind:value={nameInput} />
      </div>
      <div class="field-row two-col" style="margin-top:8px">
        <input type="number" class="text-input" min="2" max="9" bind:value={rowsInput} aria-label="Строк" />
        <input type="number" class="text-input" min="2" max="9" bind:value={colsInput} aria-label="Столбцов" />
      </div>
      <button type="submit" class="btn btn-secondary full-w" style="margin-top:8px">
        Применить размер
      </button>
    </form>

    <div class="section-label">Печать бланков в PDF (A4)</div>
    <div class="preset-row">
      <button type="button" class="btn btn-primary" onclick={() => store.downloadActiveCardPdf(false)}>
        📄 PDF бланк
      </button>
      <button type="button" class="btn btn-secondary" onclick={() => store.downloadActiveCardPdf(true)}>
        ✅ PDF с отметками
      </button>
      <button type="button" class="btn btn-ghost" onclick={() => store.downloadAllCardsPdf(false)}>
        📑 Все бланки в PDF
      </button>
    </div>

    {#if store.serverConfig.db_enabled}
      <div class="section-label">Облако PostgreSQL</div>
      <div class="preset-row">
        <button
          type="button"
          class="btn btn-secondary"
          onclick={() => store.ensurePinThen(() => store.loadPresetDeck("preset:tickets"))}
        >
          🎫 Билеты из БД
        </button>
        <button
          type="button"
          class="btn btn-ghost"
          onclick={() => store.ensurePinThen(() => store.syncDeckToServer("player:default"))}
        >
          💾 Сохранить в БД
        </button>
      </div>
    {/if}

    <div class="section-label">Массовый ввод песен (по одной на строке)</div>
    <textarea
      class="textarea-input"
      rows="5"
      placeholder="ABBA — Dancing Queen&#10;Кино — Группа крови"
      bind:value={bulkText}
    ></textarea>
    <div class="modal-actions wrap">
      <button
        type="button"
        class="btn btn-primary"
        onclick={() => store.applyBulkSongs(nameInput, rowsInput, colsInput, bulkText)}
      >
        Сохранить список
      </button>
      <button type="button" class="btn btn-secondary" onclick={() => store.shareDeckLink()}>
        🔗 Ссылка на колоду
      </button>
      <button type="button" class="btn btn-ghost" onclick={() => store.clearActiveCardMarks()}>
        🧹 Снять отметки
      </button>
    </div>

    <div class="section-label">Экспорт / Импорт JSON</div>
    <div class="modal-actions wrap">
      <button type="button" class="btn btn-ghost" onclick={copyCardJson}>
        📋 Копировать JSON
      </button>
      <button
        type="button"
        class="btn btn-danger-ghost"
        onclick={() => store.deleteActiveCard()}
      >
        🗑 Удалить карточку
      </button>
    </div>

    <textarea
      class="textarea-input"
      rows="3"
      placeholder="Вставьте JSON карточки для импорта..."
      bind:value={importJsonText}
    ></textarea>
    <button
      type="button"
      class="btn btn-secondary full-w"
      onclick={() => store.importCardJson(importJsonText)}
    >
      Импортировать JSON
    </button>
  </div>
</div>
