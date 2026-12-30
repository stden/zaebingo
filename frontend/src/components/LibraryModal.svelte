<script>
  import TrackList from "./TrackList.svelte";

  let { store } = $props();
</script>

<div class="modal-card modal-wide">
  <div class="modal-head">
    <h2>📚 История и избранное</h2>
    <button type="button" class="close-btn" aria-label="Закрыть" onclick={() => store.closeModal()}>✕</button>
  </div>

  <div class="modal-body">
    <div class="mode-pills">
      <button
        type="button"
        class={["mode-pill", { active: store.libraryFilter === "all" }]}
        onclick={() => {
          store.libraryFilter = "all";
        }}
      >
        Все треки
      </button>
      <button
        type="button"
        class={["mode-pill", { active: store.libraryFilter === "fav" }]}
        onclick={() => {
          store.libraryFilter = "fav";
        }}
      >
        ★ Избранное
      </button>
    </div>

    <input
      type="search"
      class="text-input"
      placeholder="Фильтр по названию или артисту..."
      bind:value={store.libraryQuery}
    />

    <div class="library-actions-row">
      <button type="button" class="btn btn-secondary" onclick={() => store.recheckLibrary()}>
        🔎 Проверить карточки
      </button>
      <button type="button" class="btn btn-ghost" onclick={() => store.copyLibraryPlaylist()}>
        📋 Плейлист
      </button>
      <button type="button" class="btn btn-danger-ghost" onclick={() => store.clearLibrary()}>
        🗑 Очистить
      </button>
    </div>

    <TrackList
      items={store.filteredLibrary}
      {store}
      showTime={true}
      emptyText="История Shazam пока пуста."
      onFindCards={(item) => {
        store.closeModal();
        store.shazamTrack = item;
      }}
    />
  </div>
</div>
