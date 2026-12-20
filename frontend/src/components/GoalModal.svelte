<script>
  import { getAllowedPatternsForCard, isTeamCard } from "../lib/bingo.js";

  let { store } = $props();

  const card = $derived(store.activeCard);
  const currentGoal = $derived(store.effectivePattern);
  const team = $derived(isTeamCard(card));
  const patternOptions = $derived(
    getAllowedPatternsForCard(card).map((p) => ({
      ...p,
      callPhrase: p.id === "full" && team ? p.teamCall : p.call,
    }))
  );
</script>

<div class="modal-card">
  <div class="modal-head">
    <h2>🏆 Официальные комбинации</h2>
    <button type="button" class="close-btn" aria-label="Закрыть" onclick={() => store.closeModal()}>✕</button>
  </div>

  <div class="modal-body">
    <p class="muted">
      {team
        ? "Командный бланк 5×5: доступны 2 официальные комбинации (3 приза)."
        : "Личный бланк 4×9: доступны 4 официальные комбинации (10 призов)."}
    </p>

    <div class="pattern-options">
      {#each patternOptions as p (p.id)}
        <button
          type="button"
          class={["pattern-btn", { active: currentGoal === p.id }]}
          onclick={() => store.setPattern(p.id)}
        >
          <div>{`${p.label}`}</div>
          <div class="muted">{`Кричать: «${p.callPhrase}» · Призов: ${p.slots}`}</div>
        </button>
      {/each}
    </div>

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
