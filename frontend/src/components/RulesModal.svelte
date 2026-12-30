<script>
  let { store } = $props();

  const mcpUrl = $derived(`${window.location.origin}/mcp`);

  async function copyMcpUrl() {
    try {
      await navigator.clipboard.writeText(mcpUrl);
      store.showToast("MCP URL скопирован!");
    } catch {
      store.showToast("Не удалось скопировать ссылку.");
    }
  }
</script>

<div class="modal-card modal-wide">
  <div class="modal-head">
    <h2>❓ Правила «Музыкальное ЗаеБинго»</h2>
    <button type="button" class="close-btn" aria-label="Закрыть" onclick={() => store.closeModal()}>✕</button>
  </div>

  <div class="modal-body">
    <div class="rules-card">
      <h4>Как проходит игра (13 призов за раунд)</h4>
      <p class="muted">
        Ведущий ставит фрагменты песен в случайном порядке — услышав свой трек, отмечайте клетку.
        Все комбинации на бланке действуют <strong>одновременно</strong>. Приз забирает тот, кто первым крикнет нужную фразу, пока в этой номинации ещё остались призы.
      </p>
      <ul>
        <li><strong>Пустая клетка не засчитывается</strong> (бонусных FREE-клеток нет).</li>
        <li><strong>Общие песни:</strong> при отметке песни на одной карточке её совпадения автоматически отмечаются на остальных ваших карточках.</li>
        <li>Shazam разрешён: жмите 🎧 Слушать или включите Авто-Шазам.</li>
      </ul>
    </div>

    <div class="rules-card">
      <h4>🎫 Личная карточка 4×9 (10 призов)</h4>
      <ul>
        <li>Столбец A–I (4 песни) — кричать «Да, детка!» (4 приза)</li>
        <li>Центр D2–F3 (6 серых клеток) — кричать «В яблочко!» (3 приза)</li>
        <li>Ряд 1–4 (9 песен) — кричать «Бинго!» (2 приза)</li>
        <li>Всё поле (36 песен) — кричать «Заебинго!» (1 приз)</li>
      </ul>
    </div>

    <div class="rules-card">
      <h4>👥 Командная карточка 5×5 (3 приза)</h4>
      <ul>
        <li>Обе серые диагонали X (9 песен) — кричать «Аллилуйя!» (2 приза)</li>
        <li>Всё поле (25 песен) — кричать «Мы вынесли всех!» (1 приз)</li>
        <li>Отдельные ряды и столбцы на командном бланке 5×5 приза не дают.</li>
      </ul>
    </div>

    <div class="rules-card">
      <h4>📄 Печать бланков в PDF и AI-агент (MCP)</h4>
      <p class="muted">
        Любую карточку 4×9 (A4 альбом) или 5×5 (A4 портрет) можно сохранить как готовый PDF-бланк кнопкой «📄 PDF».
      </p>
      <div class="library-actions-row" style="margin-top:8px">
        <input type="text" class="text-input" readonly value={mcpUrl} aria-label="MCP Endpoint" />
        <button type="button" class="btn btn-secondary" onclick={copyMcpUrl}>Копировать MCP</button>
      </div>
    </div>

    <button
      type="button"
      class="btn btn-danger-ghost full-w"
      onclick={() => {
        store.closeModal();
        store.resetAllCardsMarks();
      }}
    >
      🔄 Новый раунд (снять отметки и сбросить 13 призов)
    </button>
  </div>
</div>
