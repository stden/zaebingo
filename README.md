# ЗаеБинго & Shazam — веб-помощник для музыкального бинго

Публичный адрес проекта: **https://z.hara.center**

«ЗаеБинго» в Таллинне — это «Музыкальное ЗаеБинго». Это бинго, где вместо чисел песни: у каждого игрока своя карточка, у команды есть общая. Песни звучат в случайном порядке, и услышанный трек нужно зачеркнуть. Выигрывает тот, кто первым закроет нужные комбинации.

- [Материал Gloss.ee о новогодней вечеринке ЗаеБинго в Таллинне](https://www.gloss.ee/2026/11/18/zaebingo-gotovit-rozhdestvenskuyu-vecherinku-snezhnaya-koroleva-vozdushnye-akrobaty-muzykalynaya-igra-i-sotni-podarkov/)
- [Событие ЗаеБинго на Ticketshop.ee](https://ticketshop.ee/ru/events/106600)

Приложение объединяет **Rust 1.100.1 (Axum + PostgreSQL)** и **Svelte 5.63 + Vite 8**: распознавайте играющие треки с микрофона как в Shazam, сканируйте бумажные бланки камерой (OpenAI Vision), генерируйте печатные PDF-бланки прямо в браузере, синхронизируйте колоды через PostgreSQL и подключайте AI-агентов по **MCP (`/mcp`)**.

---

## Официальные правила и комбинации

В игре используются два официальных формата бланков, **13 призов за раунд** и **одновременная оценка всех комбинаций**:

- Все комбинации бланка работают **одновременно** (не нужно выбирать одну цель вручную). Приз достаётся тому, кто первым громко крикнет нужную фразу, пока в этой номинации ещё остались свободные призы; после разбора слотов (`✓`) номинация помечается как **«Разыграно»**.
- **Пустая клетка не засчитывается** (бонусных `FREE`-клеток нет).
- **Общие песни:** при отметке песни на одной карточке её совпадения автоматически отмечаются на всех ваших остальных карточках в одном шаге отмены (`↩ Отмена`).

### 🎫 Личная карточка `4×9` (36 песен, 10 призов)
| Комбинация | ID | Что нужно закрыть | Что кричать | Призов |
|---|---|---|---|---:|
| **Столбец** | `column` | Любой полный вертикальный столбец `A–I` (4 песни) | **«Да, детка!»** | 4 |
| **Центр `D2–F3`** | `center` | 6 центральных серых клеток поля `4×9` (`D2–F3`) | **«В яблочко!»** | 3 |
| **Ряд** | `row` | Любая полная горизонтальная строка `1–4` (9 песен) | **«Бинго!»** | 2 |
| **Всё поле** | `full` | Все 36 песен личного бланка целиком | **«Заебинго!»** | 1 |

### 👥 Командная карточка `5×5` (25 песен, 3 приза)
| Комбинация | ID | Что нужно закрыть | Что кричать | Призов |
|---|---|---|---|---:|
| **Обе диагонали (X)** | `cross` | Обе серые диагонали `5×5` одновременно (9 песен) | **«Аллилуйя!»** | 2 |
| **Всё поле** | `full` | Все 25 песен командного бланка целиком | **«Мы вынесли всех!»** | 1 |

*(Отдельные ряды и столбцы на командном бланке `5×5` приза не дают. На пользовательских сетках от `2×2` до `9×9` работают соответствующие личные правила; пустые клетки нигде не засчитываются.)*

---

## Возможности приложения

### Помощь во время игры и печать бланков PDF
- **Клиентский генератор PDF 1.4 (`📄 PDF`):** мгновенно формирует готовый к печати PDF прямо в браузере без отправки данных на сервер:
  - `4×9` личные бланки рендерятся в **A4 Альбом (Landscape)** с выделенной зоной `D2–F3`;
  - `5×5` командные бланки рендерятся в **A4 Портрет (Portrait)** с выделенными диагоналями `X`;
  - доступен экспорт одного бланка (пустого или с текущими отметками) или всей колоды сразу.
- **AI-сканер по фото (`📷 Скан`):** OpenAI Vision распознаёт бумажные листы `4×9`, `5×5` и других размеров и переносит песни в интерактивную сетку.
- **Нечёткий двуязычный поиск (`RU ↔ EN` транслит):** мгновенно подсвечивает песню сразу на всех карточках, умеет отмечать найденное в один тап и показывает бейджи совпадений на других вкладках.
- **Панель комбинаций и трекер 13 призов (`PrizePanel.svelte` + `GoalModal.svelte`):** показывает прогресс по всем номинациям текущего бланка одновременно, подсказки `🔥 1 до фразы` с быстрой отметкой и интерактивные чекбоксы для учёта разыгранных призов раунда.
- **Ближайшие до победы (`🔥`):** нажатие на прогресс открывает список недостающих треков и координат (`A1`–`I4`) сразу по всем ещё не разыгранным комбинациям.
- **Ссылки `#cards=...` и облачная синхронизация:** колода передаётся компактной `gzip + base64url` ссылкой или сохраняется/загружается из **PostgreSQL**.

### Полный набор функций Shazam на Rust
- **Распознавание с микрофона и Авто-Шазам:** захват звука, фильтр тишины, дедупликация, удержание экрана (`Wake Lock`) и авто-отметка при высокой уверенности (`≥ 80%`).
- **Распознавание аудиофайлов:** декодирование любых форматов через `ffmpeg` + собственный чистый Rust-фингерпринтер Shazam v2 (`rustfft` + `crc32fast`).
- **Поиск по тексту, чарты и 🎤 Караоке:** поиск через iTunes Search API и LRCLIB, 30-секундное аудио-превью и синхронизированная подсветка строк по таймкодам `.lrc`.

---

## Удалённый MCP-сервер (`/mcp`)

Приложение предоставляет Streamable HTTP **MCP-сервер** (`JSON-RPC 2.0`) на `POST /mcp` (публично доступен по `${PUBLIC_BASE_URL}/mcp`, например `https://z.hara.center/mcp`):

| Инструмент | Назначение |
|---|---|
| `import_cards` | Принимает до 16 карточек (`4×9`, `5×5`, др.) и формирует готовую ссылку `${PUBLIC_BASE_URL}/#cards=...` |
| `check_cards` | Ищет песню на карточках и одновременно оценивает все официальные комбинации ЗаеБинго с учётом уже разыгранных призов (`prize_marks`) и правила пустой клетки |
| `get_rules` | Возвращает официальные одновременные правила ЗаеБинго (`4×9` 10 призов + `5×5` 3 приза) и текущий MCP-URL |
| `search_shazam` | Ищет трек по названию, исполнителю или строчке текста (`all` \| `track` \| `lyrics`) |
| `get_lyrics` | Возвращает текст песни (`plain_lyrics`) и синхронизированный LRC (`synced_lyrics`) |

---

## Архитектура и PostgreSQL (`src/db.rs` + `src/config.rs`)

Весь код в репозитории публичный: секреты, пароли БД, PIN-коды, OpenAI-ключи и привязки к серверам хранятся только вне Git (в `EnvironmentFile` и PostgreSQL).

Приоритет загрузки настроек:
**переменная окружения → таблица PostgreSQL `public.app_settings` → безопасное значение по умолчанию (`http://localhost:8290`)**.

### Таблицы PostgreSQL

Схема создаётся автоматически при старте через `db::init_schema(&database_url)`:

```sql
CREATE TABLE IF NOT EXISTS public.app_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.zaebingo_decks (
  id          TEXT PRIMARY KEY,
  source      TEXT NOT NULL CHECK (source IN ('browser', 'mcp', 'preset')),
  cards       JSONB NOT NULL CHECK (jsonb_array_length(cards) BETWEEN 1 AND 16),
  prize_marks JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_array_length(prize_marks) <= 13),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.zaebingo_recognitions (
  deck_id       TEXT NOT NULL REFERENCES public.zaebingo_decks (id) ON DELETE CASCADE,
  event_id      UUID NOT NULL,
  seq           BIGINT GENERATED ALWAYS AS IDENTITY,
  recognized_at TIMESTAMPTZ NOT NULL,
  artist        TEXT NOT NULL,
  title         TEXT NOT NULL,
  source        TEXT NOT NULL CHECK (source IN ('Shazam', 'OpenAI')),
  cells         JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_array_length(cells) <= 16),
  PRIMARY KEY (deck_id, event_id)
);
```

Поддерживаемые ключи (`app_settings` / переменные окружения):

| Ключ в `app_settings` | Переменная окружения | Назначение | По умолчанию |
|---|---|---|---|
| — | `DATABASE_URL` | Строка подключения PostgreSQL | `""` (без БД) |
| `public_base_url` | `PUBLIC_BASE_URL` | Единый публичный URL сайта и MCP (например, `https://z.hara.center`) | `http://localhost:8290` |
| `brand_name` | `BRAND_NAME` | Имя бренда в шапке и PDF-бланках | `ЗаеБинго` |
| `zaebingo_pin` | `ZAEBINGO_PIN` | PIN-код защиты API/БД (пусто = открытый доступ) | `""` |
| `openai_api_key` | `OPENAI_API_KEY` | Ключ OpenAI для OCR-сканера карточек | `""` |
| `openai_vision_model` | `OPENAI_VISION_MODEL` | Основная Vision-модель | `gpt-4.1` |
| `openai_vision_fallback_model` | `OPENAI_VISION_FALLBACK_MODEL` | Резервная Vision-модель | `gpt-4o` |
| `max_upload_bytes` | `MAX_UPLOAD_BYTES` | Лимит загрузки фото/аудио (байты) | `12582912` |
| `bind_addr` | `BIND_ADDR` | Локальный адрес HTTP-сервера | `127.0.0.1:8290` |
| `static_dir` | `STATIC_DIR` | Директория собранной статики Svelte 5 | `static` |

Дополнительные API-маршруты при включённой PostgreSQL (`db_enabled: true`):
- `GET /api/decks/{deck_id}`, `PUT /api/decks/{deck_id}` (требуют `X-Access-Pin` при заданном PIN)
- `GET /api/recognitions/{deck_id}`, `POST /api/recognitions/{deck_id}`

---

## Документация в репозитории

- [`music.md`](music.md) — список 40 треков с игры «Музыкальное ЗаеБинго» от 19 декабря.
- [`BEST_PRACTICES.md`](BEST_PRACTICES.md) — лучшие практики Rust 1.100 и Svelte 5, применяемые в проекте.
- [`AGENTS.md`](AGENTS.md) — регламент и команды проверки для AI-агентов разработки.

---

## Структура проекта

```text
├── Cargo.toml                  # Зависимости и строгие линты Rust 1.100 (forbid unsafe, deny clippy::all)
├── rustfmt.toml                # Правила форматирования Rust
├── AGENTS.md                   # Инструкция для AI-агентов
├── BEST_PRACTICES.md           # Гайд по Rust 1.100 и Svelte 5
├── music.md                    # Плейлист декабрьской игры (40 треков)
├── src/
│   ├── main.rs                 # Точка входа бинарника
│   ├── lib.rs                  # Инициализация конфигурации, БД и graceful shutdown
│   ├── config.rs               # Приоритет env -> PostgreSQL -> defaults, PIN, rate limiter
│   ├── db.rs                   # Схема и CRUD для app_settings, zaebingo_decks, zaebingo_recognitions
│   ├── app.rs                  # Axum HTTP-роутер, статика, REST API (/api/*) и интеграционные тесты
│   ├── mcp.rs                  # Streamable HTTP MCP-сервер (официальные 4×9 / 5×5 правила)
│   ├── ocr.rs                  # OpenAI Vision OCR распознавание карточек
│   ├── shazam.rs               # Клиент Shazam, декодирование через ffmpeg, iTunes, LRCLIB
│   └── signature.rs            # Чистый Rust аудио-фингерпринтер Shazam v2
├── tests/
│   ├── binary_e2e.rs           # E2E-тесты реального бинарника (SIGTERM / SIGINT)
│   ├── integration_api.rs      # Интеграционные HTTP/MCP/Static/Auth тесты бинарника
│   └── invariants_and_stress.rs # Инварианты 4×9/5×5, стресс 16 карточек, конкурентный rate limiter
├── benches/
│   └── core_benchmarks.rs      # Бенчмарки Criterion 0.8 (Shazam FFT, MCP, OCR, rate limiter)
└── frontend/                   # Svelte 5 + Vite + Vitest + ESLint + svelte-check
    ├── package.json
    ├── vite.config.js          # Сборка в ../static и пороги 100% Vitest V8 по всем файлам
    ├── eslint.config.js
    ├── jsconfig.json
    ├── playwright.config.ts    # Конфиг Playwright E2E (локальный Vite и live URL)
    ├── src/
    │   ├── main.js             # Монтирование App
    │   ├── App.svelte          # Главная оболочка интерфейса (руны Svelte 5)
    │   ├── styles.css          # Адаптивные стили включая 4×9 и 5×5 зоны
    │   ├── components/         # 15 модульных Svelte 5 компонентов (включая PrizePanel)
    │   └── lib/                # api, audio, bingo, lyrics, matcher, pdf, scanner, share, storage, store.svelte
    └── tests/                  # Vitest (unit + invariants + benchmarks) и Playwright E2E (e2e/zb.spec.ts)
```

---

## Локальный запуск и проверка (линтеры + 100% покрытие)

### Требования
- **Rust** `1.100+` (`rustfmt`, `clippy`, `cargo-llvm-cov`)
- **PostgreSQL** `15+`
- **ffmpeg** в `PATH`
- **Node.js** `22+` (`npm`)

### 1. База данных и сборка
```bash
psql "$DATABASE_URL" -c "\dt"
export DATABASE_URL="postgres://<user>:<password>@127.0.0.1:5432/zaebingo"
export PUBLIC_BASE_URL="https://z.hara.center"

cd frontend && npm ci && npm run build && cd ..
cargo build --release
./target/release/zb-server
```

### 2. Полная проверка качества и покрытия 100%

**Rust:**
```bash
cargo fmt --check
cargo clippy --all-targets -- -D warnings
TEST_DATABASE_URL="postgres://<user>:<password>@127.0.0.1:5432/zaebingo_test" \
  cargo llvm-cov --show-missing-lines
TEST_DATABASE_URL="postgres://<user>:<password>@127.0.0.1:5432/zaebingo_test" \
  cargo +nightly llvm-cov --branch --show-missing-lines
cargo bench --bench core_benchmarks
```
Покрытие: **100.00% Regions / Functions / Lines / Branches** (`6446` Regions, `431` Functions, `4678` Lines, `508` Branches) во всех 9 Rust-модулях (`24` unit-теста + `2` `binary_e2e.rs` + `1` `integration_api.rs` + `6` `invariants_and_stress.rs` = `33` теста).

**Svelte 5 & JS (`frontend/`):**
```bash
cd frontend
npm run check     # eslint 10 + svelte-check (TS 7) + vitest 5 (100% coverage) + vite 8 build
npm run bench     # Vitest 5 бенчмарки (tests/benchmarks/core.bench.js)
npm run test:e2e  # 8 браузерных E2E-тестов в Chromium (Playwright 1.66)
```
Выполняет `eslint .`, `svelte-check`, `vitest run --coverage` (**100.00% Statements / Branches / Functions / Lines** без единого исключённого файла исходников, `35` тестов в `6` файлах), `vite build` и Playwright E2E (`tests/e2e/zb.spec.ts`).
