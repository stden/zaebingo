<script>
  import TrackList from "./TrackList.svelte";

  let { store } = $props();

  const MODES = [
    { id: "all", label: "Всё сразу" },
    { id: "track", label: "Трек / артист" },
    { id: "lyrics", label: "По строчке текста" },
  ];

  function onAudioPicked(e) {
    const file = e.currentTarget.files?.[0];
    e.currentTarget.value = "";
    if (file) store.ensurePinThen(() => store.recognizeAudioFile(file));
  }
</script>

<div class="modal-card modal-wide">
  <div class="modal-head">
    <h2>🎧 Shazam Поиск · Чарты · Текст</h2>
    <button type="button" class="close-btn" aria-label="Закрыть" onclick={() => store.closeModal()}>✕</button>
  </div>

  <div class="modal-body">
    <form
      class="shazam-search-form"
      onsubmit={(e) => {
        e.preventDefault();
        store.ensurePinThen(() => store.runShazamSearch());
      }}
    >
      <input
        type="search"
        class="text-input"
        placeholder="Исполнитель, трек или строчка..."
        bind:value={store.searchInput}
      />
      <button type="submit" class="btn btn-primary">Искать</button>
    </form>

    <div class="mode-pills">
      {#each MODES as m (m.id)}
        <button
          type="button"
          class={["mode-pill", { active: store.shazamSearchMode === m.id }]}
          onclick={() => {
            store.shazamSearchMode = m.id;
          }}
        >
          {`${m.label}`}
        </button>
      {/each}
    </div>

    <div class="field-row two-col">
      <select
        class="select-input"
        value={store.chartsCountry}
        onchange={(e) => {
          store.chartsCountry = e.currentTarget.value;
        }}
      >
        <option value="ee">Эстония</option>
        <option value="ru">Россия</option>
        <option value="gb">UK</option>
        <option value="us">USA</option>
        <option value="global">Мир</option>
      </select>
      <button
        type="button"
        class="btn btn-secondary"
        onclick={() => store.ensurePinThen(() => store.runShazamCharts(store.chartsCountry))}
      >
        🔥 Топ-чарт
      </button>
    </div>

    <label class="btn btn-ghost file-btn full-w">
      <span>🎵 Загрузить аудиофрагмент</span>
      <input type="file" accept="audio/*" class="hidden" onchange={onAudioPicked} />
    </label>

    {#if store.searchStatus.text}
      <p class="muted">{`${store.searchStatus.text}`}</p>
    {/if}

    <TrackList
      items={store.searchResults}
      {store}
      emptyText="Введите запрос или откройте топ-чарт."
      onFindCards={(track) => {
        store.closeModal();
        store.shazamTrack = track;
      }}
    />
  </div>
</div>
