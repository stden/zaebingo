# Руководство для AI-агентов (`AGENTS.md`)

Этот файл описывает устройство репозитория, обязательные команды проверки и ограничения безопасности.

## 1. Обзор проекта
Веб-приложение и MCP-сервер для игры **«Музыкальное ЗаеБинго» & Shazam** (публичный домен задаётся через `PUBLIC_BASE_URL` / PostgreSQL `app_settings`):
- **Backend:** Rust 1.100.1 (`src/*.rs`) — Axum REST API (`/api/*`), Streamable HTTP MCP (`/mcp`), Rust-фингерпринтинг аудио Shazam v2 (`src/signature.rs`, `src/shazam.rs`), OCR-распознавание карточек по фото (`src/ocr.rs`), PostgreSQL (`src/db.rs`, `src/config.rs`).
- **Frontend:** Svelte 5.63 + Vite 8 (`frontend/`) — интерфейс с рунами (`$state`/`$derived`), генератор печатных PDF 1.4 бланков (`frontend/src/lib/pdf.js`), собирается в `static/`.

## 2. Официальные правила игры в коде
При правках правил (`src/mcp.rs`, `frontend/src/lib/bingo.js`, `frontend/src/lib/store.svelte.js`) соблюдайте правила настоящего **«Музыкального ЗаеБинго»**:
- **Одновременный зачёт и трекер 13 призов (`prize_marks[0..13]`):** игрок не выбирает одну цель вручную — все комбинации на бланке активны **одновременно**, пока в данной номинации остаются неразыгранные призы. После разбора всех слотов номинация переходит в статус «Разыграно» и исключается из побед и подсказок `1–2 до фразы`.
- **Пустая клетка не засчитывается (`cellHasSong && marked`):** бонусных `FREE`-клеток на официальных бланках нет.
- **Общие песни:** при отметке песни на одной карточке её совпадения автоматически отмечаются на остальных карточках в одном шаге отмены (`undo`).
- **Личная карточка `4×9`** (10 призов):
  1. `column` (Столбец `A–I`, 4 песни) — «Да, детка!» (`4` приза)
  2. `center` (Центр `D2–F3`: индексы `[12, 13, 14, 21, 22, 23]`) — «В яблочко!» (`3` приза)
  3. `row` (Ряд `1–4`, 9 песен) — «Бинго!» (`2` приза)
  4. `full` (Всё поле, 36 песен) — «Заебинго!» (`1` приз)
- **Командная карточка `5×5`** (3 приза; ряды и столбцы приза не дают):
  1. `cross` (Обе диагонали `[0, 4, 6, 8, 12, 16, 18, 20, 24]`) — «Аллилуйя!» (`2` приза)
  2. `full` (Всё поле, 25 песен) — «Мы вынесли всех!» (`1` приз)

Не добавляйте обратно удалённые неофициальные фигуры (`line`, `diagonal`, `two_lines`, `corners`, `frame`, `custom`) и выбор одного режима вместо одновременного зачёта.

## 3. Команды разработки и проверки (обязательны перед коммитом)

### Rust (требует `TEST_DATABASE_URL` на изолированную тестовую БД PostgreSQL)
```bash
cargo fmt --check
cargo clippy --all-targets -- -D warnings
TEST_DATABASE_URL="postgres://<user>:<password>@127.0.0.1:5432/zaebingo_test" \
  cargo llvm-cov --show-missing-lines
cargo bench --bench core_benchmarks
```
Ожидаемый результат: **0 предупреждений Clippy**, `33` теста (`24` unit + `2` `binary_e2e` + `1` `integration_api` + `6` `invariants_and_stress`) и **100.00%** по `Regions`, `Functions` и `Lines` во всех модулях.

### Svelte 5 + Vite + Vitest (из директории `frontend/`)
```bash
cd frontend
npm run lint          # ESLint 10 + eslint-plugin-svelte
npm run typecheck     # svelte-check 4.8 + TypeScript 7 (--tsconfig ./jsconfig.json)
npm run test:coverage # Vitest 5 V8 (100% Statements / Branches / Functions / Lines across all src/**/*.{js,svelte}, 35 тестов в 6 файлах)
npm run bench         # Vitest 5 микробенчмарки (tests/benchmarks/core.bench.js)
npm run test:e2e      # Playwright 1.66 E2E в реальном Chromium (tests/e2e/zb.spec.ts, 8 тестов)
npm run build         # Vite 8 сборка в ../static/
# или одной командой:
npm run check
```
Никогда не исключайте файлы из `frontend/src/` в `vite.config.js` ради завышения покрытия.

## 4. Строгие правила безопасности и приватности
1. **Никакого SQLite и `rusqlite`:** конфигурация, колоды (`zaebingo_decks`) и история распознаваний (`zaebingo_recognitions`) работают только с PostgreSQL.
2. **Ноль секретов и приватных данных в Git:** не коммитьте `.env*`, реальные строки `DATABASE_URL`, пароли, PIN-коды, OpenAI-ключи, IP-адреса серверов или тестовые базы.
3. **Единый публичный домен из конфигурации:** не зашивайте продакшн-домены в клиентском JS или Rust-логике — используйте `PUBLIC_BASE_URL` на сервере и `window.location.origin` / `window.location.host` на клиенте.
4. Подробнее о стиле кода — см. [`BEST_PRACTICES.md`](BEST_PRACTICES.md); список песен декабрьской игры — в [`music.md`](music.md).
