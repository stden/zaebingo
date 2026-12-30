<script>
  import BingoGrid from "./components/BingoGrid.svelte";
  import BingoOverlay from "./components/BingoOverlay.svelte";
  import CardSettingsModal from "./components/CardSettingsModal.svelte";
  import CellModal from "./components/CellModal.svelte";
  import ClosestModal from "./components/ClosestModal.svelte";
  import GoalModal from "./components/GoalModal.svelte";
  import LibraryModal from "./components/LibraryModal.svelte";
  import PinModal from "./components/PinModal.svelte";
  import PrizePanel from "./components/PrizePanel.svelte";
  import RulesModal from "./components/RulesModal.svelte";
  import ScanModal from "./components/ScanModal.svelte";
  import ShazamBanner from "./components/ShazamBanner.svelte";
  import ShazamSearchModal from "./components/ShazamSearchModal.svelte";
  import TrackModal from "./components/TrackModal.svelte";
  import { createGameStore } from "./lib/store.svelte.js";

  let { store = createGameStore() } = $props();

  let audioEl = $state(null);

  $effect(() => {
    let cleanup = () => {};
    let active = true;
    store.init(audioEl).then((fn) => {
      if (active) cleanup = fn;
      else fn();
    });
    return () => {
      active = false;
      cleanup();
    };
  });

  const brandTitle = $derived(store.serverConfig.brand_name || "Z.HARA");
  const tabsView = $derived(
    store.game.cards.map((card) => ({
      id: card.id,
      name: card.name,
      active: card.id === store.activeCard.id,
      badge: store.searchQuery
        ? store.localMatches.filter((m) => m.cardId === card.id).length
        : 0,
    }))
  );
</script>

<svelte:document onvisibilitychange={store.handleVisibilityChange} />
<svelte:window onpagehide={store.handlePageHide} />

<div class="app-shell">
  <header class="top-bar">
    <div class="brand-row">
      <div class="brand">
        <img class="brand-logo" src="/icon.svg" alt="" width="28" height="28" />
        <div class="brand-text">
          <span class="brand-name">{`${brandTitle}`}</span>
          <span class="brand-sub">ЗаеБинго · Shazam</span>
        </div>
      </div>

      <div class="quick-actions">
        <button
          type="button"
          class="icon-btn"
          onclick={() => store.downloadActiveCardPdf(false)}
          title="Скачать PDF-бланк"
        >
          📄 <span>PDF</span>
        </button>
        <button
          type="button"
          class={["icon-btn", { active: store.editMode }]}
          onclick={() => {
            store.editMode = !store.editMode;
          }}
        >
          ✏️ <span>Правка</span>
        </button>
        <button type="button" class="icon-btn" onclick={() => store.openScanModal()}>
          📷 <span>Скан</span>
        </button>
        <button type="button" class="icon-btn" onclick={() => store.openModal("shazam-search")}>
          🔎 <span>Поиск</span>
        </button>
        <button type="button" class="icon-btn" onclick={() => store.openModal("library")}>
          📚 <span class="pill-count">{`${store.game.library.length}`}</span>
        </button>
        <button type="button" class="icon-btn" onclick={() => store.openModal("card-settings")}>
          ⚙️ <span>Карточка</span>
        </button>
        <button type="button" class="icon-btn" onclick={() => store.openModal("rules")}>
          ❓ <span>Правила</span>
        </button>
      </div>
    </div>

    <div class="card-tabs-row">
      <div class="card-tabs" role="tablist">
        {#each tabsView as tab (tab.id)}
          <button
            type="button"
            role="tab"
            aria-selected={tab.active}
            class={["card-tab", { active: tab.active }]}
            onclick={() => store.selectCard(tab.id)}
          >
            <span>{`${tab.name}`}</span>
            {#if tab.badge > 0}
              <span class="tab-badge">{`${tab.badge}`}</span>
            {/if}
          </button>
        {/each}
      </div>
      <button type="button" class="tab-add" aria-label="Добавить карточку" onclick={() => store.addCard()}>
        +
      </button>
    </div>

    <div class="status-strip">
      <button type="button" class="goal-pill" onclick={() => store.openModal("goal")}>
        {`🏆 Призы ${store.prizeLedger.totalRemaining}/${store.prizeLedger.totalCount}`}
      </button>
      <button
        type="button"
        class={["status-progress", { hot: store.progressHot }]}
        onclick={() => store.openModal("closest")}
      >
        {`${store.progressText}`}
      </button>
      <button
        type="button"
        class="undo-btn"
        disabled={store.undoStack.length === 0}
        onclick={() => store.undoLastMark()}
      >
        ↩ Отмена
      </button>
    </div>

    {#if store.autoShazamActive}
      <div class="auto-banner">
        <span class="pulse-dot"></span>
        <span>{`${store.autoStatusText}`}</span>
        <button type="button" class="mini-btn" onclick={() => store.stopAutoShazam()}>Стоп</button>
      </div>
    {/if}
  </header>

  <main class="main-area">
    <ShazamBanner {store} />
    <PrizePanel {store} />
    <BingoGrid {store} />
  </main>

  <footer class="bottom-bar">
    <div class="listen-row">
      {#if store.recording || store.busy}
        <div class="meter-bar-row">
          {#each store.meterBars as h, idx (idx)}
            <span class="meter-bar" style={`height:${h}px`}></span>
          {/each}
          <span class="meter-time">{`${store.meterCountdown}`}</span>
        </div>
      {/if}

      <button
        type="button"
        class={["shazam-btn", { recording: store.recording, busy: store.busy }]}
        onclick={() => store.ensurePinThen(() => store.runSingleListen())}
      >
        <span class="shazam-rings"></span>
        <span>
          {store.recording ? "⏹ Стоп запись" : store.busy ? "⏳ Распознаю..." : "🎧 Слушать Shazam"}
        </span>
      </button>

      <button
        type="button"
        class={["auto-btn", { active: store.autoShazamActive }]}
        onclick={() => {
          if (store.autoShazamActive) store.stopAutoShazam();
          else store.ensurePinThen(() => store.startAutoShazam());
        }}
      >
        {store.autoShazamActive ? "Авто ON" : "Авто"}
      </button>
    </div>

    <div class="search-row">
      <div class="search-input-wrap">
        <span>🔍</span>
        <input
          type="search"
          class="search-input"
          placeholder="Быстрый поиск по вашим карточкам..."
          bind:value={store.searchQuery}
        />
        {#if store.searchQuery}
          <button
            type="button"
            class="clear-search"
            aria-label="Очистить поиск"
            onclick={() => {
              store.searchQuery = "";
            }}
          >
            ✕
          </button>
        {/if}
        <button
          type="button"
          class="search-shazam-btn"
          onclick={() => {
            store.searchInput = store.searchQuery;
            store.openModal("shazam-search");
            if (store.searchQuery) store.ensurePinThen(() => store.runShazamSearch(store.searchQuery));
          }}
        >
          Shazam
        </button>
      </div>

      {#if store.unmarkedLocal.length > 0}
        <div class="search-other-tabs">
          <button
            type="button"
            class="mini-btn cyan"
            onclick={() => store.applyBatchMark(store.unmarkedLocal)}
          >
            {`✓ Отметить найденные (${store.unmarkedLocal.length})`}
          </button>
        </div>
      {/if}

      {#if store.otherTabsHits.length > 0}
        <div class="search-other-tabs">
          <span>{`На других: ${store.otherTabsHits.map(([n, c]) => `${n} (${c})`).join(", ")}`}</span>
        </div>
      {/if}
    </div>
  </footer>
</div>

{#if store.toastText}
  <div class="toast" role="status">{`${store.toastText}`}</div>
{/if}

<BingoOverlay {store} />

{#if store.activeModal}
  <div class="modal" role="dialog" aria-modal="true">
    {#if store.activeModal === "scan"}
      <ScanModal {store} />
    {:else if store.activeModal === "shazam-search"}
      <ShazamSearchModal {store} />
    {:else if store.activeModal === "track"}
      <TrackModal {store} />
    {:else if store.activeModal === "library"}
      <LibraryModal {store} />
    {:else if store.activeModal === "goal"}
      <GoalModal {store} />
    {:else if store.activeModal === "card-settings"}
      <CardSettingsModal {store} />
    {:else if store.activeModal === "cell"}
      <CellModal {store} />
    {:else if store.activeModal === "closest"}
      <ClosestModal {store} />
    {:else if store.activeModal === "rules"}
      <RulesModal {store} />
    {:else if store.activeModal === "pin"}
      <PinModal {store} />
    {/if}
  </div>
{/if}

<audio bind:this={audioEl} class="hidden"></audio>
