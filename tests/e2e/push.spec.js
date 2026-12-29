// @ts-check
const { test, expect } = require("@playwright/test");

// The default headless shell denies every notification, full Chromium does not
test.use({ channel: "chromium" });

test.describe("basa - Push reminders", () => {
  test("A push message is shown as a notification by the service worker", async ({ page, context, baseURL }) => {
    await context.grantPermissions(["notifications"], { origin: baseURL });
    await page.goto("/");
    await page.evaluate(async () => { await navigator.serviceWorker.register("sw.js"); await navigator.serviceWorker.ready; });
    const session = await context.newCDPSession(page);
    const registered = new Promise((resolve) => {
      session.on("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => { if (registrations.length) resolve(registrations[0].registrationId); });
    });
    await session.send("ServiceWorker.enable");
    const registrationId = await registered;
    // Leave the dashboard: only the worker is left to handle the message
    await page.goto("/icon.svg");
    await session.send("ServiceWorker.deliverPushMessage", {
      origin: baseURL, registrationId, data: JSON.stringify({ title: "Time for Amlodipine", body: "08:00", tag: "dose-1" })
    });
    await page.goto("/");
    await expect.poll(() => page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      return (await registration.getNotifications()).map((item) => item.title);
    })).toEqual(["Time for Amlodipine"]);
  });
});
