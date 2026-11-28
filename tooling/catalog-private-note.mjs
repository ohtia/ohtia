import path from "node:path";
import { expect } from "@playwright/test";
import { captureCatalog } from "./catalog-character.mjs";

export async function verifyPrivateNoteSpecimen(page, url, engine, output) {
  const { message } = await import("../packages/contracts/dist/index.js");
  const previousViewport = page.viewportSize();
  try {
    await page.setViewportSize({ width: 320, height: 650 });
    for (const [locale, appearance] of [
      ["en-US", "light"],
      ["ko-KR", "dark"],
    ]) {
      const text = (key, params = {}) => message(locale, key, params);
      await page.goto(`${url}?screen=private-note&locale=${locale}&appearance=${appearance}`);
      const note = page.locator(".private-note");
      await expect(note).toBeVisible();
      await expect(note).toContainText(text("privateNote.privacy"));
      expect(await page.locator("main").evaluate((node) => node.scrollWidth)).toBeLessThanOrEqual(
        320,
      );
      const title = page.getByLabel(text("privateNote.titleLabel"));
      await expect(title).toHaveValue(/Questions for the supervisor/u);
      await expect(page.getByRole("button", { name: text("privateNote.save") })).toHaveCount(0);
      await title.fill("");
      await expect(note).toContainText(text("privateNote.unsaved"));
      await page.getByRole("button", { name: text("privateNote.save") }).click();
      await expect(page.getByRole("alert")).toBeFocused();
      await expect(title).toHaveAttribute("aria-invalid", "true");
      if (output)
        await captureCatalog(page, {
          path: path.join(output, `${engine}-private-note-${locale}.png`),
        });
    }
  } finally {
    if (previousViewport) await page.setViewportSize(previousViewport);
  }
}
