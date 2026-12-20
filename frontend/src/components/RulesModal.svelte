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
      <h4>Как проходит игра</h4>
      <p class="muted">
        Ведущий ставит фрагменты песен в случайном порядке — если слышите свой трек, отмечайте клетку.
        Shazam разрешён: жмите 🎧 Слушать или включите Авто-Шазам.
      </p>
    </div>

    <div class="rules-card">
      <h4>🎫 Личная карточка 4×9 (10 призов)</h4>
      <ul>
        <li>Столбец (4 клетки) — кричать «Да, детка!» (4 приза)</li>
        <li>Центр D2–F3 (6 клеток) — кричать «В яблочко!» (3 приза)</li>
        <li>Ряд (9 клеток) — кричать «Бинго!» (2 приза)</li>
        <li>Всё поле (36 клеток) — кричать «Заебинго!» (1 приз)</li>
      </ul>
    </div>

    <div class="rules-card">
      <h4>👥 Командная карточка 5×5 (3 приза)</h4>
      <ul>
        <li>Обе диагонали X (9 клеток) — кричать «Аллилуйя!» (2 приза)</li>
        <li>Всё поле (25 клеток) — кричать «Мы вынесли всех!» (1 приз)</li>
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
      🔄 Новый раунд (снять все отметки)
    </button>
  </div>
</div>
