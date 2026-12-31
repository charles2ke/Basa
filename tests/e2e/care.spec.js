// @ts-check
const { test, expect } = require("@playwright/test");
const care = require("../../care.js");

async function openTab(page, tab) {
  await page.click("#btn-hamburger");
  await page.click(`button[data-tab='${tab}']`);
  await expect(page.locator(`#panel-${tab}`)).toBeVisible();
}

/** Stand-in for server/: same routes and the same merge rules, kept in memory. */
async function useServer(page, collections, extra = {}) {
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/api/v1/", "");
    if (extra[path]) return extra[path](route);
    const key = path.replace("collections/", "");
    if (request.method() === "PUT") {
      const { value, updatedAt } = request.postDataJSON();
      const old = collections[key];
      const merged = old && ["doseLog", "helpRequests", "wellnessJournal", "medStock"].includes(key)
        ? care.mergeCollection(key, old.value, value) : value;
      collections[key] = { value: merged, updatedAt };
      return route.fulfill({ json: collections[key] });
    }
    return route.fulfill({ json: path === "collections" ? collections : {} });
  });
  await page.route("**/", async (route) => {
    if (!route.request().isNavigationRequest()) return route.continue();
    const response = await route.fetch();
    const html = (await response.text()).replace("<head>", '<head><meta name="basa-api" content="/api/v1">');
    return route.fulfill({ response, body: html });
  });
}

test.describe("basa - Shared care circle", () => {
  test("Nothing new is contacted, requested or registered by default", async ({ page }) => {
    const external = [];
    page.on("request", (request) => {
      const { hostname } = new URL(request.url());
      if (hostname !== "localhost") external.push(hostname);
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto("/");
    await openTab(page, "settings");
    await expect(page.locator("#notify-mode")).toContainText("Off.");
    expect(external.filter((host) => host !== "ipapi.co")).toEqual([]);
    expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
    expect(errors).toEqual([]);
  });

  test("A dose ticked on one device is taken on the other and stays taken", async ({ browser }) => {
    const collections = {};
    const open = async () => {
      const context = await browser.newContext();
      const page = await context.newPage();
      await useServer(page, collections);
      await page.goto("/");
      return page;
    };
    const completed = (page, id = 1) => page.evaluate((key) => window.state.routines.find((routine) => routine.id === key).completed, id);
    const first = await open();
    await expect.poll(() => Object.keys(collections)).toContain("routines");
    const second = await open();
    expect(await completed(second)).toBe(false);

    await first.evaluate(() => window.toggleRoutineComplete(1));
    await expect.poll(() => JSON.stringify(collections.doseLog || {})).toContain("takes");
    // The second device still has the old copy and saves something else
    await second.evaluate(() => window.toggleRoutineComplete(2));
    await expect.poll(() => Object.keys(collections.doseLog.value).length).toBe(2);
    for (const page of [first, second]) {
      await page.reload();
      await expect.poll(() => completed(page)).toBe(true);
      await expect.poll(() => completed(page, 2)).toBe(true);
      await page.context().close();
    }
  });

  test("Help requests, journal and starter plans work from the keyboard", async ({ page }) => {
    await page.goto("/");
    await openTab(page, "circle");
    await page.fill("#care-person", "Asha");
    await page.fill("#request-title", "Take Maa to clinic Tuesday");
    await page.press("#request-title", "Enter");
    const list = page.locator("#request-list");
    await list.getByRole("button", { name: "I got this" }).press("Enter");
    await expect(list).toContainText("Asha is on it");
    await page.selectOption("#journal-mood", "2");
    await page.fill("#journal-symptoms", "Dizzy in the morning");
    await page.locator("#journal-form button[type='submit']").press("Enter");
    await expect(page.locator("#journal-list")).toContainText("Dizzy in the morning");
    await page.locator("#template-list button").first().press("Enter");
    await expect(list).toContainText("Book the follow-up appointment");
    await page.reload();
    await openTab(page, "circle");
    await expect(list).toContainText("Asha is on it");
  });

  test("Every new form field has an accessible name", async ({ page }) => {
    await page.goto("/");
    const unnamed = await page.evaluate((tags) => Array.from(document.querySelectorAll(
      ["#panel-circle", "#panel-reports", "#panel-settings", "#app-lock"].map((id) => tags.map((tag) => `${id} ${tag}`).join(",")).join(",")
    )).filter((field) => !field.labels.length && !field.getAttribute("aria-label")).map((field) => field.id), ["input", "select", "textarea"]);
    expect(unnamed).toEqual([]);
  });

  test("Low stock is flagged and the doctor report prints alone", async ({ page }) => {
    await page.goto("/");
    await openTab(page, "reports");
    await page.fill("#stock-count", "4");
    await page.click("#stock-form button[type='submit']");
    await expect(page.locator("#stock-list")).toContainText("4 left, enough for 4 days");
    await page.fill("#visit-questions", "Is the dizziness from the new tablet?");
    await page.click("#btn-report-visit");
    const report = page.locator("#report-preview");
    await expect(report).toContainText("Is the dizziness from the new tablet?");
    await expect(report).toContainText("sample or simulated readings");
    await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
    await page.emulateMedia({ media: "print" });
    await expect(report).toBeVisible();
    await expect(page.locator("header").first()).toBeHidden();
    await expect(page.locator("#stock-list")).toBeHidden();
    await page.emulateMedia({ media: "screen" });
    await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
    await openTab(page, "overview");
    await expect(page.locator("#care-alerts-card")).toContainText("4 left");
  });

  test("The calendar file is a download with one alarm per routine", async ({ page }) => {
    await page.goto("/");
    await openTab(page, "reports");
    const [download] = await Promise.all([page.waitForEvent("download"), page.click("#btn-export-ics")]);
    expect(download.suggestedFilename()).toMatch(/\.ics$/);
    const text = require("fs").readFileSync(await download.path(), "utf8");
    expect(text.match(/BEGIN:VALARM/g)).toHaveLength(3);
  });

  test("An encrypted backup restores identical records on a fresh browser", async ({ page, browser }) => {
    await page.goto("/");
    await page.evaluate(() => {
      window.state.careNotes.unshift({ id: 99, author: "Asha", timestamp: "2026-10-01T08:00:00.000Z", text: "private note" });
      window.toggleRoutineComplete(1);
    });
    await openTab(page, "settings");
    await page.fill("#backup-passphrase", "correct horse");
    await page.fill("#backup-passphrase-repeat", "correct horse");
    const [download] = await Promise.all([page.waitForEvent("download"), page.click("#encrypted-export-form button[type='submit']")]);
    const file = await download.path();
    expect(require("fs").readFileSync(file, "utf8")).not.toContain("private note");
    const data = (target) => target.evaluate(() => window.buildBackup().data);
    const original = await data(page);

    const context = await browser.newContext();
    const fresh = await context.newPage();
    await fresh.goto("/");
    await openTab(fresh, "settings");
    await fresh.setInputFiles("#restore-file", file);
    await fresh.fill("#restore-passphrase", "wrong horse");
    await fresh.click("#restore-form button[type='submit']");
    await expect(fresh.locator("#restore-status")).toContainText("Wrong passphrase");
    expect(JSON.stringify(await data(fresh))).not.toContain("private note");
    await fresh.fill("#restore-passphrase", "correct horse");
    await fresh.click("#restore-form button[type='submit']");
    await expect(fresh.locator("#restore-status")).toContainText("Backup restored");
    expect(await data(fresh)).toEqual(original);
    await context.close();
  });

  test("The app lock hides the records until the PIN is entered", async ({ page }) => {
    await page.goto("/");
    await openTab(page, "settings");
    await page.fill("#lock-pin", "2468");
    await page.fill("#lock-pin-repeat", "2468");
    await page.click("#btn-lock-set");
    await expect(page.locator("#lock-status")).toContainText("App lock is on.");
    await page.reload();
    await expect(page.locator("#app-lock")).toBeVisible();
    await expect(page.locator("#main-content")).toBeHidden();
    await expect(page.locator("#lock-emergency")).toBeVisible();
    await page.fill("#unlock-pin", "1111");
    await page.press("#unlock-pin", "Enter");
    await expect(page.locator("#unlock-status")).toHaveText("Wrong PIN.");
    await page.fill("#unlock-pin", "2468");
    await page.press("#unlock-pin", "Enter");
    await expect(page.locator("#app-lock")).toBeHidden();
    await expect(page.locator("#main-content")).toBeVisible();
  });

  test("Simulated data is labelled and the new tabs are translated", async ({ page }) => {
    await page.goto("/");
    await openTab(page, "geofence");
    await expect(page.locator("#panel-geofence")).toContainText(/simulated/i);
    await expect(page.locator("#ambient-alert-badge")).toContainText(/simulated/i);
    for (const [language, words] of [["hi", "मदद"], ["bn", "সাহায্য"]]) {
      await page.evaluate((code) => window.setLanguage(code), language);
      await openTab(page, "circle");
      await expect(page.locator("#panel-circle")).toContainText(words);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
      expect(overflow).toBe(false);
    }
  });
});
