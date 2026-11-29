/* global document, getComputedStyle */
import path from "node:path";
import { expect } from "@playwright/test";
import { captureCatalog, watchCatalogPage } from "./catalog-character.mjs";

/** Text boxes that clip their content or overlap another inside the open Model comboboxes. */
function layoutProblems(element) {
  const clipped = [
    ...element.querySelectorAll(
      ".agent-row *, .agent-choice *, .model-combobox *, .model-combobox-empty",
    ),
  ]
    // Inline boxes report no client width in every engine, a field scrolls its own text and a
    // screen-reader announcement is clipped on purpose.
    .filter(
      (node) =>
        getComputedStyle(node).display !== "inline" &&
        !node.classList.contains("primitive-announcement") &&
        node.tagName !== "INPUT" &&
        node.tagName !== "SELECT" &&
        node.tagName !== "OPTION" &&
        node.scrollWidth > node.clientWidth + 1,
    )
    .map((node) => `${node.tagName}.${node.className}`);
  const boxes = [...element.querySelectorAll('[role="option"] > *, .model-combobox > input')].map(
    (node) => node.getBoundingClientRect(),
  );
  const overlapping = boxes.some((a, i) =>
    boxes.some(
      (b, j) =>
        i < j &&
        a.left < b.right - 0.5 &&
        b.left < a.right - 0.5 &&
        a.top < b.bottom - 0.5 &&
        b.top < a.bottom - 0.5,
    ),
  );
  return { clipped, overlapping };
}

/** The Model comboboxes of Settings › Agents and the first-model question, open and filtered. */
export async function verifyAgentsSpecimen(page, url, engine, output) {
  const watch = await watchCatalogPage(page, url, "Agents", engine);
  const cases = [];
  try {
    for (const width of [560, 288])
      for (const locale of ["en-US", "de-DE", "ko-KR"]) {
        await page.setViewportSize({ width: width + 32, height: 2400 });
        await page.goto(`${url}?screen=agents&locale=${locale}&width=${width}`);
        await page.evaluate(() => document.fonts.ready);
        const panel = page.locator(".agents-specimen");
        const fields = panel.locator('input[role="combobox"]');
        // Default model, Virgilio, Josefa and the first-model question.
        await expect(fields).toHaveCount(4);
        for (const index of [0, 2, 3]) {
          const field = fields.nth(index);
          await field.focus();
          await page.keyboard.press("ArrowDown");
          await expect(field).toHaveAttribute("aria-expanded", "true");
        }
        // Each field keeps its list open only while focused, so the last one is shown open.
        const first = fields.nth(3);
        await expect(panel.locator('[role="listbox"]')).toHaveCount(1);
        await expect(panel.locator('[role="option"]')).toHaveCount(4);
        expect(await panel.evaluate(layoutProblems)).toEqual({ clipped: [], overlapping: false });
        await captureCatalog(panel, {
          path: path.join(output, `${engine}-agents-${locale}-${width}-open.png`),
        });
        await first.fill("research");
        await expect(panel.locator('[role="option"]')).toHaveCount(2);
        await first.fill("zzz");
        await expect(panel.locator(".model-combobox-empty")).toBeVisible();
        // With no option to show, no empty list is rendered and the popup reads collapsed.
        await expect(panel.locator('[role="listbox"]')).toHaveCount(0);
        await expect(first).toHaveAttribute("aria-expanded", "false");
        expect(await panel.evaluate(layoutProblems)).toEqual({ clipped: [], overlapping: false });
        await page.keyboard.press("Escape");
        await expect(first).toHaveAttribute("aria-expanded", "false");
        // Josefa's open row, with its combobox listing the default option first.
        const josefa = fields.nth(2);
        await josefa.focus();
        await page.keyboard.press("ArrowDown");
        await expect(panel.locator('[role="option"]')).toHaveCount(5);
        expect(await panel.evaluate(layoutProblems)).toEqual({ clipped: [], overlapping: false });
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
          ),
        ).toBe(true);
        await captureCatalog(panel, {
          path: path.join(output, `${engine}-agents-${locale}-${width}.png`),
        });
        cases.push({ locale, width, comboboxes: 4 });
      }
    await watch.assert();
    return {
      cases,
      limitations: ["Synthetic model lists only; no main process, keyring or network."],
    };
  } finally {
    await watch.dispose();
  }
}
