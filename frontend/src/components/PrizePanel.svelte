<script>
  import { cellCoord } from "../lib/matcher.js";
  import { cellTextKey } from "../lib/share.js";

  let { store } = $props();

  const card = $derived(store.activeCard);
  const res = $derived(store.evalRes);
  const ledger = $derived(store.prizeLedger);

  const rulesView = $derived(
    res.byRule.map((rule) => ({
      key: rule.key,
      label: rule.label,
      call: rule.call,
      exhausted: rule.exhausted,
      ready: !rule.exhausted && rule.completedCount > 0,
      statusText: rule.exhausted
        ? "Разыграно"
        : rule.completedCount > 0
          ? `✅ Кричите «${rule.call}»!`
          : `Осталось ${rule.remaining} · ${rule.progressDone}/${rule.progressTotal}`,
      slots: rule.slots.map((claimed, idx) => ({
        slotIndex: rule.slotStart + idx,
        claimed,
        aria: `${rule.call}: приз ${idx + 1}`,
      })),
    }))
  );

  const hotView = $derived(
    res.hotTargets.map((h) => {
      const coord = cellCoord(Math.floor(h.idx / card.cols), h.idx % card.cols);
      return {
        idx: h.idx,
        label: `[${coord}] ${cellTextKey(card.cells[h.idx])} → ${h.call}`,
      };
    })
  );
</script>

<section class="prize-panel" aria-label="Комбинации и призы">
  <div class="prize-panel-head">
    <span class="prize-panel-title">
      {`${res.allExhausted ? "Призы за бланк разыграны" : `Осталось призов в раунде: ${ledger.totalRemaining}/${ledger.totalCount}`}`}
    </span>
    <button type="button" class="mini-btn" onclick={() => store.openModal("goal")}>
      Все 13 призов
    </button>
  </div>

  <div class="prize-cards-row">
    {#each rulesView as r (r.key)}
      <div class={["prize-rule-card", { ready: r.ready, exhausted: r.exhausted }]}>
        <div class="prize-rule-top">
          <span class="prize-rule-name">{`${r.label}`}</span>
          <span class="prize-rule-cry">{`«${r.call}»`}</span>
        </div>
        <div class="prize-rule-status">{`${r.statusText}`}</div>
        <div class="prize-slots">
          {#each r.slots as slot (slot.slotIndex)}
            <button
              type="button"
              class={["prize-slot-btn", { claimed: slot.claimed }]}
              aria-label={slot.aria}
              aria-pressed={slot.claimed}
              onclick={() => store.togglePrizeSlot(slot.slotIndex)}
            >
              {slot.claimed ? "✓" : "🎁"}
            </button>
          {/each}
        </div>
      </div>
    {/each}
  </div>

  {#if !res.allExhausted && hotView.length > 0}
    <div class="quick-next-bar">
      <span class="quick-next-label">🔥 1 до фразы:</span>
      {#each hotView as h (h.idx)}
        <button
          type="button"
          class="quick-next-chip"
          onclick={() => store.toggleCellMark(card.id, h.idx, true)}
        >
          {`${h.label}`}
        </button>
      {/each}
    </div>
  {/if}
</section>
