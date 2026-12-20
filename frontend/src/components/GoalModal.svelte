<script>
  let { store } = $props();

  const ledger = $derived(store.prizeLedger);
  const sections = $derived([
    {
      title: "🎫 Личная 4×9 (10 призов)",
      rules: ledger.rules.filter((r) => r.sheet === "personal"),
    },
    {
      title: "👥 Командная 5×5 (3 приза)",
      rules: ledger.rules.filter((r) => r.sheet === "team"),
    },
  ]);
</script>

<div class="modal-card modal-wide">
  <div class="modal-head">
    <h2>🏆 Призы и настройки раунда</h2>
    <button type="button" class="close-btn" aria-label="Закрыть" onclick={() => store.closeModal()}>✕</button>
  </div>

  <div class="modal-body">
    <p class="muted">
      {`Всего разыграно: ${ledger.totalClaimed} из ${ledger.totalCount} · Осталось: ${ledger.totalRemaining}. Нажмите на слот 🎁, когда приз в раунде уже забран.`}
    </p>

    {#each sections as sec (sec.title)}
      <div class="section-label">{`${sec.title}`}</div>
      <div class="prize-modal-list">
        {#each sec.rules as rule (rule.key)}
          <div class={["prize-modal-row", { exhausted: rule.exhausted }]}>
            <div class="prize-modal-info">
              <div class="prize-modal-title">{`${rule.label} · «${rule.call}»`}</div>
              <div class="muted">{`${rule.desc} · Осталось: ${rule.remaining}/${rule.slotCount}`}</div>
            </div>
            <div class="prize-slots">
              {#each rule.slots as claimed, idx (rule.slotStart + idx)}
                <button
                  type="button"
                  class={["prize-slot-btn", { claimed }]}
                  aria-label={`${rule.call}: приз ${idx + 1}`}
                  aria-pressed={claimed}
                  onclick={() => store.togglePrizeSlot(rule.slotStart + idx)}
                >
                  {claimed ? "✓" : "🎁"}
                </button>
              {/each}
            </div>
          </div>
        {/each}
      </div>
    {/each}

    <div class="section-label">Режим игры</div>
    <label class="toggle-row">
      <span>Авто-отметка при уверенности ≥ 80%</span>
      <input
        type="checkbox"
        checked={store.game.autoMark}
        onchange={(e) => store.setAutoMark(e.currentTarget.checked)}
      />
    </label>

    <label class="field-row">
      <span>Интервал Авто-Шазама (секунды)</span>
      <select
        class="select-input"
        value={String(store.game.autoIntervalSec)}
        onchange={(e) => store.setAutoInterval(e.currentTarget.value)}
      >
        <option value="10">10 сек</option>
        <option value="12">12 сек</option>
        <option value="15">15 сек</option>
        <option value="20">20 сек</option>
      </select>
    </label>

    <label class="toggle-row">
      <span>Не гасить экран во время игры</span>
      <input
        type="checkbox"
        checked={store.wakeLockActive}
        onchange={(e) => store.setWakeLock(e.currentTarget.checked)}
      />
    </label>
  </div>
</div>
