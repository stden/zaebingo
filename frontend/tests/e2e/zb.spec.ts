import { test, expect } from "@playwright/test";

test.describe("z.hara.center bingo E2E", () => {
  test.beforeEach(async ({ page }) => {
    await page.route("**/api/config", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          backend: "rust-axum",
          brand_name: "Z.HARA",
          pin_required: false,
          shazam_available: true,
          ocr_available: true,
          db_enabled: false,
        }),
      })
    );
    await page.route("**/api/decks/**", (route) =>
      route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ detail: "not found" }),
      })
    );
  });

  test("renders 4x9 personal and 5x5 team cards with official prize zones and 13-prize panel", async ({ page }) => {
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto("/");
    await expect(page.locator(".brand-name")).toContainText("Z.HARA");
    await expect(page.locator(".goal-pill")).toContainText("13/13");
    await expect(page.locator(".cell")).toHaveCount(36);
    await expect(page.locator(".cell.official-zone")).toHaveCount(6);
    await expect(page.locator(".prize-rule-card")).toHaveCount(4);

    await page.getByRole("tab", { name: /Командная 5×5/ }).click();
    await expect(page.locator(".cell")).toHaveCount(25);
    await expect(page.locator(".cell.official-zone")).toHaveCount(9);
    await expect(page.locator(".prize-rule-card")).toHaveCount(2);
    expect(errors).toEqual([]);
  });

  test("loads demo songs, propagates shared songs across sheets, and supports atomic undo", async ({ page }) => {
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto("/");
    await page.getByRole("button", { name: /Карточка/ }).click();
    await page.getByRole("button", { name: /Демо-песни/ }).click();

    await page.getByRole("tab", { name: /Командная 5×5/ }).click();
    await page.getByRole("button", { name: /Карточка/ }).click();
    await page.getByRole("button", { name: /Демо-песни/ }).click();

    await page.getByRole("tab", { name: /Личная 4×9/ }).click();
    await expect(page.locator(".cell").first()).toContainText("Крошка моя");

    // Cell 0 ("Руки Вверх — Крошка моя") is shared between 4x9 and 5x5
    await page.locator(".cell").first().click();
    await expect(page.locator(".cell").first()).toHaveClass(/marked/);
    await expect(page.locator(".toast")).toContainText("Общая песня");

    await page.getByRole("tab", { name: /Командная 5×5/ }).click();
    await expect(page.locator(".cell").first()).toHaveClass(/marked/);

    // Atomic undo unmarks both
    await page.locator(".undo-btn").click();
    await expect(page.locator(".cell").first()).not.toHaveClass(/marked/);
    await page.getByRole("tab", { name: /Личная 4×9/ }).click();
    await expect(page.locator(".cell").first()).not.toHaveClass(/marked/);
    expect(errors).toEqual([]);
  });

  test("rejects blank cells, supports edit mode + CellModal, and persists across reload", async ({ page }) => {
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto("/");
    // Empty cell cannot be marked
    await page.locator(".cell").first().click();
    await expect(page.locator(".cell").first()).not.toHaveClass(/marked/);
    await expect(page.locator(".toast")).toContainText("Пустая клетка");

    // Edit cell 0
    const editBtn = page.getByRole("button", { name: /Правка/ });
    await editBtn.click();
    await expect(editBtn).toHaveClass(/active/);
    await page.locator(".cell").first().click();
    await page.getByLabel("Название песни").fill("Группа крови");
    await page.getByLabel("Исполнитель").fill("Кино");
    await page.getByLabel("Отмечена").check();
    await page.getByRole("button", { name: "Сохранить" }).click();

    await page.reload();
    await expect(page.locator(".brand-name")).toContainText("Z.HARA");
    await expect(page.locator(".cell").first()).toContainText("Группа крови");
    await expect(page.locator(".cell").first()).toHaveClass(/marked/);
    expect(errors).toEqual([]);
  });

  test("evaluates simultaneous 4x9 wins, quick 1-away chips, and prize exhaustion", async ({ page }) => {
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto("/");
    await page.getByRole("button", { name: /Карточка/ }).click();
    await page.getByRole("button", { name: /Демо-песни/ }).click();

    // Mark 3 of 4 in column A (indices 0, 9, 18) -> 1-away quick chip appears for index 27
    await page.locator(".cell").nth(0).click();
    await page.locator(".cell").nth(9).click();
    await page.locator(".cell").nth(18).click();

    await expect(page.locator(".quick-next-chip").first()).toContainText("A4");
    await page.locator(".quick-next-chip").first().click();

    // Winning overlay for column A -> «Да, детка!»
    const overlay = page.getByRole("dialog", { name: "Победа" });
    await expect(overlay).toBeVisible();
    await expect(overlay.locator(".bingo-headline")).toHaveText("Да, детка!");
    await overlay.getByRole("button", { name: /Отметить приз выданным/ }).click();
    await expect(page.locator(".goal-pill")).toContainText("12/13");

    // Exhaust remaining 3 column prizes on PrizePanel -> shows Разыграно
    for (let s = 2; s <= 4; s++) {
      await page.getByRole("button", { name: `Да, детка!: приз ${s}` }).click();
    }
    await expect(page.locator(".prize-rule-card").first()).toContainText("Разыграно");

    await page.reload();
    await expect(page.locator(".goal-pill")).toContainText("9/13");
    expect(errors).toEqual([]);
  });

  test("evaluates 5x5 team rules (rows give no prize, both diagonals X trigger Аллилуйя!)", async ({ page }) => {
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto("/");
    await page.getByRole("tab", { name: /Командная 5×5/ }).click();
    await page.getByRole("button", { name: /Карточка/ }).click();
    await page.getByRole("button", { name: /Демо-песни/ }).click();

    // Mark full row 2 (indices 5..9): NO prize on team sheet
    for (const idx of [5, 6, 7, 8, 9]) {
      await page.locator(".cell").nth(idx).click();
    }
    await expect(page.getByRole("dialog", { name: "Победа" })).toHaveCount(0);

    // Complete both diagonals X (0, 4, 6, 8, 12, 16, 18, 20, 24)
    for (const idx of [0, 4, 12, 16, 18, 20, 24]) {
      await page.locator(".cell").nth(idx).click();
    }
    const overlay = page.getByRole("dialog", { name: "Победа" });
    await expect(overlay).toBeVisible();
    await expect(overlay.locator(".bingo-headline")).toHaveText("Аллилуйя!");
    expect(errors).toEqual([]);
  });

  test("supports search, modals (Closest, Goal, Rules), and full round reset", async ({ page }) => {
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto("/");
    await page.getByRole("button", { name: /Карточка/ }).click();
    await page.getByRole("button", { name: /Демо-песни/ }).click();

    // Fuzzy translit search
    await page.getByPlaceholder("Быстрый поиск по вашим карточкам...").fill("kroshka");
    await expect(page.getByRole("button", { name: /Отметить найденные/ })).toBeVisible();
    await page.getByRole("button", { name: /Отметить найденные/ }).click();
    await page.getByRole("button", { name: "Очистить поиск" }).click();
    await expect(page.locator(".cell").first()).toHaveClass(/marked/);

    // ClosestModal
    await page.locator(".status-progress").click();
    await expect(page.getByRole("heading", { name: /Ближайшие комбинации/ })).toBeVisible();
    await page.getByRole("button", { name: "Закрыть" }).click();

    // GoalModal
    await page.locator(".goal-pill").click();
    await expect(page.getByRole("heading", { name: /Призы и настройки раунда/ })).toBeVisible();
    await page.getByRole("button", { name: "Да, детка!: приз 1" }).nth(1).click();
    await expect(page.locator(".goal-pill")).toContainText("12/13");
    await page.getByRole("button", { name: "Закрыть" }).click();

    // RulesModal + full reset
    page.once("dialog", (d) => d.accept());
    await page.getByRole("button", { name: /Правила/ }).click();
    await expect(page.getByRole("heading", { name: /Правила/ })).toBeVisible();
    await page.getByRole("button", { name: /Новый раунд/ }).click();

    await expect(page.locator(".cell").first()).not.toHaveClass(/marked/);
    await expect(page.locator(".goal-pill")).toContainText("13/13");
    expect(errors).toEqual([]);
  });

  test("generates #cards= share links and downloads standard PDF blanks", async ({ page }) => {
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto("/");
    await page.getByRole("button", { name: /Карточка/ }).click();
    await page.getByRole("button", { name: /Демо-песни/ }).click();

    // Share link updates location hash cleanly
    await page.getByRole("button", { name: /Карточка/ }).click();
    await page.getByRole("button", { name: /Ссылка на колоду/ }).click();
    await expect.poll(() => page.evaluate(() => window.location.hash)).toMatch(/^#cards=/);
    await page.getByRole("button", { name: "Закрыть" }).click();

    // Real PDF download
    const downloadPromise = page.waitForEvent("download");
    await page.getByTitle("Скачать PDF-бланк").click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe("zaebingo-4x9.pdf");
    expect(errors).toEqual([]);
  });

  test("enforces PIN gate on wrong code, unlocks with 123456, and opens Library modal", async ({ page }) => {
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.route("**/api/config", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          backend: "rust-axum",
          brand_name: "Z.HARA",
          pin_required: true,
          shazam_available: true,
          ocr_available: true,
          db_enabled: false,
        }),
      })
    );
    await page.route("**/api/pin/verify", async (route) => {
      const payload = route.request().postDataJSON();
      if (payload?.pin === "123456") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true }),
        });
      } else {
        await route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({ detail: "Неверный PIN-код" }),
        });
      }
    });
    await page.route("**/api/shazam/charts**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ tracks: [] }),
      })
    );

    await page.goto("/");

    // Open Library modal
    await page.getByRole("button", { name: /📚/ }).click();
    await expect(page.getByRole("heading", { name: /История и избранное/ })).toBeVisible();
    await expect(page.getByText("История Shazam пока пуста.")).toBeVisible();
    await page.getByRole("button", { name: "★ Избранное" }).click();
    await page.getByRole("button", { name: "Закрыть" }).click();

    // Trigger PIN-gated Shazam chart action
    await page.getByRole("button", { name: /Поиск/ }).click();
    await page.getByRole("button", { name: /Топ-чарт/ }).click();
    await expect(page.getByRole("heading", { name: /Введите PIN-код/ })).toBeVisible();

    await page.getByPlaceholder("••••").fill("0000");
    await page.getByRole("button", { name: "Подтвердить" }).click();
    await expect(page.locator(".error-text")).toContainText("Неверный PIN-код");

    await page.getByPlaceholder("••••").fill("123456");
    await page.getByRole("button", { name: "Подтвердить" }).click();
    await expect(page.locator(".toast")).toContainText("PIN подтверждён!");
    await expect(page.getByRole("heading", { name: /Введите PIN-код/ })).toHaveCount(0);
    expect(errors).toEqual([]);
  });
});
