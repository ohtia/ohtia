// V05/V06 on the assembled desktop renderer, real preload and an isolated SQLite store.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { _electron, expect } from "@playwright/test";
import { message, portLimits } from "../packages/contracts/dist/index.js";
import {
  developmentLaunch,
  prepareDevelopmentRoot,
  shortTemporaryDirectory,
} from "./desktop-launch.mjs";
import { setNativeViewport } from "./design-viewport.mjs";
import {
  confirmProjectRenameFixture,
  createProjectRenameFixture,
  originalTitle,
  otherTitle,
  selectProject,
} from "./project-rename-acceptance.mjs";

const [prepared] = process.argv.slice(2);
if (!prepared || !path.isAbsolute(prepared))
  throw new Error("Use an absolute runtime directory produced by desktop:prepare.");

const attempt = shortTemporaryDirectory("ohtia-profile-");
const root = prepareDevelopmentRoot(attempt);
const launch = developmentLaunch(root, prepared, attempt);
let app;
const receipt = {
  artifact: createHash("sha256")
    .update(fs.readFileSync(path.join(prepared, "prepared.json")))
    .digest("hex"),
  host: { platform: process.platform, architecture: os.arch(), release: os.release() },
  locale: null,
  cases: [],
  limitations: [
    "Uses a synthetic setup-confirmed fixture and makes no provider call.",
    "Composition is driven through Chromium CDP. No OS IME or manual assistive journey was exercised.",
    "Delayed stage replies and an unavailable profile read are exercised by unit tests, not on this path.",
  ],
};

function record(name) {
  receipt.cases.push(name);
}

async function start(timeZone) {
  app = await _electron.launch({
    executablePath: launch.executable,
    args: [launch.app, ...launch.args],
    env: { ...launch.env, OHTIA_RUNTIME_ACCEPTANCE: "1", ...(timeZone ? { TZ: timeZone } : {}) },
    chromiumSandbox: true,
    artifactsDir: attempt,
  });
  const page = await app.firstWindow();
  await expect
    .poll(async () => (await page.evaluate(() => window.ohtia.foundation.readStatus().result)).ok, {
      timeout: portLimits.service_start_ms * 2,
    })
    .toBe(true);
  await page.evaluate(() => window.ohtia.bootstrap.openStorage());
  await expect
    .poll(() => page.evaluate(async () => (await window.ohtia.bootstrap.read()).state), {
      timeout: portLimits.service_start_ms * 2,
    })
    .toBe("storage_ready");
  return page;
}

const documentArea = (page) => page.locator(".workspace-documents");
const profile = (page) => documentArea(page).locator(".thesis-profile");
const field = (page, key) => profile(page).locator(`[data-profile-field="${key}"]`);
const heading = (page, key) => profile(page).locator(`[data-profile-section="${key}"] h3`);
const tab = (page, key) => documentArea(page).getByRole("tab", { name: text(key), exact: true });
const button = (scope, key, params) =>
  scope.getByRole("button", { name: text(key, params), exact: true });
const text = (key, params = {}) => message(receipt.locale, key, params);
const sectionName = (key) => text(`profile.section.${key}`);

async function openProfile(page) {
  await button(page.locator(".project-explorer"), "profile.title").press("Enter");
  await expect(tab(page, "profile.title")).toBeFocused();
  await expect(profile(page)).toBeVisible();
}
async function openFromNavigator(page, action, target) {
  await tab(page, "workspace.navigator").press("Enter");
  const overview = documentArea(page).locator(".navigator");
  await button(
    overview,
    action === "schedule" ? "profile.openSchedule" : `profile.section.${action}`,
  ).press("Enter");
  await expect(heading(page, target)).toBeFocused();
  await expect(tab(page, "profile.title")).toHaveCount(1);
}
async function editSection(page, key) {
  await button(profile(page), "profile.editSection", { section: sectionName(key) }).press("Enter");
  await expect(
    profile(page).locator(`[data-profile-section="${key}"] input:checked`).first(),
  ).toBeFocused();
}
const state = (page, key, value) =>
  field(page, key).locator(`input[type="radio"][value="${value}"]`);

console.log(`Thesis profile workspace evidence: ${attempt}`);
try {
  let page = await start();
  const projects = await createProjectRenameFixture(page);
  await app.close();
  app = undefined;
  confirmProjectRenameFixture(path.join(root, "research", "ohtia.db3"), projects);
  page = await start();
  receipt.locale = await page.locator("html").getAttribute("lang");
  await selectProject(page, originalTitle);
  const focus = () =>
    documentArea(page).getByRole("region", { name: text("navigator.focus.title") });
  const focusActivity = () => focus().getByLabel(text("navigator.focus.activity"));
  await expect(focus()).toContainText(text("navigator.focus.empty"));
  await focusActivity().focus();
  await page.keyboard.press("ArrowDown");
  await expect(focusActivity()).toHaveValue("capture_context");
  await expect(focus()).toContainText(text("navigator.focus.empty"));
  await page.keyboard.press("Tab");
  const confirmFocus = button(focus(), "navigator.focus.confirm");
  await expect(confirmFocus).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(focus().getByRole("status")).toHaveText(text("navigator.focus.notice.saved"));
  record("explicit-focus-before-stage-entry-without-provider");
  await openProfile(page);
  await expect(profile(page)).toContainText(text("profile.unset"));
  await expect(page.locator(".project-explorer")).toContainText(
    text("profile.sectionUnanswered", { count: 8 }),
  );
  await editSection(page, "schedule");
  await state(page, "deadline", "unknown").check();
  await openFromNavigator(page, "research", "research");
  await openFromNavigator(page, "schedule", "schedule");
  await expect(state(page, "deadline", "unknown")).toBeChecked();
  await selectProject(page, otherTitle);
  await openProfile(page);
  await expect(profile(page)).toContainText(text("profile.unset"));
  await expect(field(page, "deadline").locator("input")).toHaveCount(0);
  await selectProject(page, originalTitle);
  // Returning to the project selects Navigator; the profile tab keeps its pending input.
  await tab(page, "profile.title").press("Enter");
  await expect(state(page, "deadline", "unknown")).toBeChecked();
  await button(profile(page), "profile.save").press("Enter");
  await expect(profile(page)).toContainText(text("profile.savedVersion", { number: 1 }));
  await expect(field(page, "deadline")).toContainText(text("profile.state.unknown"));
  await expect(
    button(profile(page), "profile.editSection", { section: sectionName("schedule") }),
  ).toBeFocused();
  record("single-tab-section-keyboard-pending-project-switch-and-partial-save");

  await openFromNavigator(page, "research", "research");
  await editSection(page, "research");
  await state(page, "questions", "known").check();
  await button(field(page, "questions"), "profile.addItem").press("Enter");
  const firstQuestion = field(page, "questions").getByRole("textbox").first();
  await expect(firstQuestion).toBeFocused();
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.imeSetComposition", { text: "한", selectionStart: 1, selectionEnd: 1 });
    await page.keyboard.insertText("한");
    await page.keyboard.press("Enter");
    await expect(profile(page)).toContainText(text("profile.savedVersion", { number: 1 }));
  } finally {
    await cdp.detach();
  }
  const question = "한글 연구 질문 · ملاحظات";
  await firstQuestion.fill(question);

  const review = (page) =>
    profile(page).getByRole("region", { name: text("profile.review.title") });
  await expect(review(page)).toContainText(text("profile.review.none"));
  await expect(review(page)).toContainText(text("profile.review.unsaved"));
  await review(page)
    .getByText(text("profile.review.inspect", { number: 1 }), { exact: true })
    .press("Enter");
  await expect(
    review(page).getByRole("textbox", { name: text("profile.review.conditions") }),
  ).toBeVisible();
  const condition = "Confirmar el requisito de extensión";
  await review(page)
    .getByRole("textbox", { name: text("profile.review.conditions") })
    .fill(condition);
  await button(review(page), "profile.review.confirm").press("Enter");
  await expect(review(page)).toContainText(text("profile.review.latest", { number: 1 }));
  await expect(review(page)).toContainText(text("profile.review.decision.confirmed"));
  await expect(review(page)).toContainText(condition);
  await expect(firstQuestion).toHaveValue(question);
  record("explicit-review-of-saved-revision-with-unsaved-edit-and-open-condition");

  const opened = app.waitForEvent("window");
  await page.evaluate(() => window.ohtia.bootstrap.newWindow());
  const second = await opened;
  await selectProject(second, originalTitle);
  await openFromNavigator(second, "research", "research");
  await editSection(second, "research");
  await state(second, "topic", "known").check();
  await field(second, "topic").getByRole("textbox").first().fill("Competing topic");
  await button(profile(second), "profile.save").press("Enter");
  await expect(profile(second)).toContainText(text("profile.savedVersion", { number: 2 }));
  await expect(profile(page)).toContainText(text("profile.conflict"));
  await expect(profile(page)).toContainText(text("profile.savedVersion", { number: 1 }));
  await expect(firstQuestion).toHaveValue(question);
  await button(profile(page), "profile.compare").press("Enter");
  await expect(profile(page)).toContainText(text("profile.savedVersion", { number: 2 }));
  await expect(firstQuestion).toHaveValue(question);
  await button(profile(page), "profile.save").press("Enter");
  await expect(profile(page)).toContainText(text("profile.savedVersion", { number: 3 }));
  await expect(field(page, "topic")).toContainText("Competing topic");
  await expect(page.locator(".project-explorer")).toContainText(
    text("profile.sectionUnanswered", { count: 6 }),
  );
  record("known-question-composition-competing-version-and-checked-save");

  const subtitle = "부제 · Optional subtitle";
  await button(profile(page), "profile.addSubtitle").press("Enter");
  const rename = page.locator("dialog[open]");
  const subtitleInput = rename.getByRole("textbox", { name: text("project.rename.subtitle") });
  await expect(subtitleInput).toBeFocused();
  await subtitleInput.fill(subtitle);
  await button(rename, "project.rename.save").press("Enter");
  await expect(rename).toHaveCount(0);
  await expect(profile(page).locator(".profile-subtitle-text")).toHaveText(subtitle);
  await expect(profile(second).locator(".profile-subtitle-text")).toHaveText(subtitle);
  record("subtitle-saved-with-the-title-revision-in-both-windows");

  const native = await app.browserWindow(page);
  try {
    await setNativeViewport(page, native, { width: 320, height: 650, zoomFactor: 1 });
    for (const appearance of ["light", "dark"]) {
      await page.evaluate(
        (appearance) => (document.documentElement.dataset.appearance = appearance),
        appearance,
      );
      await expect(profile(page)).toBeVisible();
      const { scrollWidth, clientWidth } = await profile(page).evaluate((node) => ({
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
      }));
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
      // The working title spans the document width inside the profile's insets.
      const spans = await profile(page).evaluate((article) => {
        const style = getComputedStyle(article);
        const inner =
          article.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        return Math.abs(
          article.querySelector(".profile-thesis-title").getBoundingClientRect().width - inner,
        );
      });
      expect(spans).toBeLessThanOrEqual(1);
      await page.screenshot({ path: path.join(attempt, `profile-${appearance}.png`) });
    }
    await tab(page, "workspace.navigator").press("Enter");
    await expect(focusActivity()).toBeVisible();
    for (const appearance of ["light", "dark"]) {
      await page.evaluate(
        (appearance) => (document.documentElement.dataset.appearance = appearance),
        appearance,
      );
      const { scrollWidth, clientWidth } = await focus().evaluate((node) => ({
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
      }));
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
    }
    record("narrow-navigator-focus-reflow-both-themes");
  } finally {
    await native.dispose();
  }
  record("narrow-profile-reflow-both-themes");
  await app.close();
  app = undefined;
  page = await start();
  await selectProject(page, originalTitle);
  await openFromNavigator(page, "research", "research");
  await expect(profile(page)).toContainText(text("profile.savedVersion", { number: 3 }));
  await expect(field(page, "questions")).toContainText(question);
  await expect(review(page)).toContainText(text("profile.review.latest", { number: 1 }));
  await expect(review(page)).toContainText(text("profile.review.historical"));
  await expect(review(page)).toContainText(text("profile.review.changed"));
  await review(page).getByText(text("profile.review.previous"), { exact: true }).press("Enter");
  await expect(review(page).locator("details[open] .profile-review-synthesis")).toContainText(
    text("profile.state.unknown"),
  );
  record("restart-restores-review-evidence-and-requires-review-of-new-revision");
  await expect(field(page, "questions")).toContainText(text("profile.origin.researcher_statement"));
  await openFromNavigator(page, "schedule", "schedule");
  await expect(field(page, "deadline")).toContainText(text("profile.state.unknown"));
  await expect(profile(page).locator(".profile-subtitle-text")).toHaveText(subtitle);
  record("restart-restores-version-values-attribution-and-subtitle");

  // The Navigator overview reads the saved profile and the stage projection without starting work.
  const overview = () => documentArea(page).locator(".navigator");
  const deadlineText = () => overview().locator(".navigator-deadline");
  const showNavigator = async () => {
    await tab(page, "workspace.navigator").press("Enter");
    await expect(overview().locator(".research-stages")).toBeVisible();
  };
  await showNavigator();
  await expect(focus().locator(".navigator-focus-current")).toHaveText(
    text("navigator.focus.action.capture_context"),
  );
  await expect(focus()).toContainText(text("navigator.focus.review"));
  await expect(deadlineText()).toContainText(text("navigator.deadline.unknown"));
  const steps = overview().locator(".research-stage-select");
  await expect(steps).toHaveCount(8);
  await expect(steps.first()).toHaveAttribute("aria-pressed", "true");
  await expect(overview().locator(".navigator-stage")).toContainText(text("navigator.notStarted"));
  await expect(overview().locator('.research-stage[data-kind="milestone"]')).toContainText(
    text("navigator.milestone.pending"),
  );
  await steps.first().focus();
  await page.keyboard.press("Tab");
  await expect(steps.nth(1)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(steps.nth(1)).toHaveAttribute("aria-pressed", "true");
  await expect(overview().locator(".navigator-stage")).toContainText(text("navigator.laterStage"));
  await expect(steps.first()).toContainText(text("navigator.state.notStarted"));
  await focusActivity().selectOption("write_manuscript");
  await button(focus(), "navigator.focus.confirm").press("Enter");
  await expect(focus().locator(".navigator-focus-current")).toHaveText(
    text("navigator.focus.action.write_manuscript"),
  );
  await expect(overview().locator(".navigator-stage")).toContainText(text("navigator.laterStage"));
  record("focus-review-after-profile-change-and-explicit-local-override-with-unavailable-workflow");
  const weekly = () => overview().getByRole("region", { name: text("navigator.weekly.title") });
  const deadlineProposal = text("navigator.weekly.clarify_deadline.what");
  const chooseDeadline = () =>
    button(weekly(), "navigator.weekly.choose", { action: deadlineProposal });
  await expect(weekly().locator("[data-session]")).toContainText(
    text("navigator.focus.action.write_manuscript"),
  );
  await chooseDeadline().press("Enter");
  await expect(focus().locator(".navigator-focus-current")).toHaveText(
    text("navigator.focus.action.write_manuscript"),
  );
  await expect(button(focus(), "navigator.focus.confirm")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(focus().getByRole("status")).toHaveText(text("navigator.focus.notice.saved"));
  await expect(focus().locator(".navigator-focus-current")).toHaveText(deadlineProposal);
  await expect(weekly().locator("[data-session]")).toContainText(deadlineProposal);
  await expect(steps.first()).toContainText(text("navigator.state.notStarted"));
  record("weekly-priority-preview-confirmation-and-matching-local-receipt");

  await openFromNavigator(page, "schedule", "schedule");
  await editSection(page, "schedule");
  await state(page, "deadline", "inapplicable").check();
  await button(profile(page), "profile.save").press("Enter");
  await expect(profile(page)).toContainText(text("profile.savedVersion", { number: 4 }));
  await showNavigator();
  await expect(deadlineText()).toContainText(text("navigator.deadline.inapplicable"));
  await expect(chooseDeadline()).toHaveCount(0);
  await expect(focus().locator(".navigator-focus-current")).toHaveText(deadlineProposal);
  await openFromNavigator(page, "schedule", "schedule");
  await editSection(page, "schedule");
  await state(page, "deadline", "known").check();
  await field(page, "deadline").locator('input[type="date"]').fill("2027-06-30");
  await button(profile(page), "profile.save").press("Enter");
  await expect(profile(page)).toContainText(text("profile.savedVersion", { number: 5 }));
  const calendar = new Intl.DateTimeFormat(receipt.locale, {
    dateStyle: "long",
    timeZone: "UTC",
  }).format(Date.UTC(2027, 5, 30));
  await showNavigator();
  await expect(deadlineText()).toContainText(calendar);
  receipt.timeZones = [await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)];
  await selectProject(page, otherTitle);
  await showNavigator();
  await expect(overview().locator("h2")).toHaveText(otherTitle);
  await expect(focus()).toContainText(text("navigator.focus.empty"));
  await expect(deadlineText()).toContainText(text("navigator.deadline.pending"));
  await selectProject(page, originalTitle);
  await showNavigator();
  await expect(deadlineText()).toContainText(calendar);
  for (const timeZone of ["Asia/Seoul", "Pacific/Honolulu"]) {
    await app.close();
    app = undefined;
    page = await start(timeZone);
    await selectProject(page, originalTitle);
    await showNavigator();
    expect(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe(
      timeZone,
    );
    await expect(deadlineText()).toContainText(calendar);
    await expect(focus().locator(".navigator-focus-current")).toHaveText(deadlineProposal);
    receipt.timeZones.push(timeZone);
  }
  record("navigator-deadline-states-stage-map-keyboard-project-switch-and-time-zones");

  // Private notes: created before any corpus, saved through the real IPC and SQLite, kept across
  // a two-window conflict and a restart, and never shown outside their own project.
  const note = (window) => documentArea(window).locator(".private-note");
  const noteTitle = (window) => note(window).getByLabel(text("privateNote.titleLabel"));
  const noteBody = (window) => note(window).getByLabel(text("privateNote.bodyLabel"));
  const explorer = (window) => window.locator(".project-explorer");
  await button(explorer(page), "privateNote.new").press("Enter");
  await expect(note(page)).toContainText(text("privateNote.privacy"));
  await noteTitle(page).fill("Packaged note · 한글");
  await noteBody(page).fill("Before any corpus.\nSecond line.");
  expect(await noteBody(page).evaluate((node) => getComputedStyle(node).fontFamily)).toContain(
    "IBM Plex Serif",
  );
  await button(note(page), "privateNote.save").press("Enter");
  await expect(note(page)).toContainText(text("privateNote.savedRevision", { number: "1" }));
  const rowName = new RegExp("^Packaged note · 한글");
  await expect(explorer(page).getByRole("button", { name: rowName })).toHaveCount(1);
  const openedNote = app.waitForEvent("window");
  await page.evaluate(() => window.ohtia.bootstrap.newWindow());
  const other = await openedNote;
  await selectProject(other, originalTitle);
  await explorer(other).getByRole("button", { name: rowName }).press("Enter");
  await expect(noteBody(other)).toHaveValue("Before any corpus.\nSecond line.");
  await noteBody(page).fill("First window text.");
  await noteBody(other).fill("Second window text.");
  await button(note(other), "privateNote.save").press("Enter");
  await expect(note(other)).toContainText(text("privateNote.savedRevision", { number: "2" }));
  await expect(note(page)).toContainText(text("privateNote.conflict"));
  await expect(noteBody(page)).toHaveValue("First window text.");
  await button(note(page), "privateNote.loadLatest").press("Enter");
  await expect(note(page)).toContainText("Second window text.");
  await button(note(page), "privateNote.save").press("Enter");
  await expect(note(page)).toContainText(text("privateNote.savedRevision", { number: "3" }));
  await expect(noteBody(other)).toHaveValue("First window text.");
  const noteNative = await app.browserWindow(page);
  try {
    await setNativeViewport(page, noteNative, { width: 320, height: 650, zoomFactor: 1 });
    for (const appearance of ["light", "dark"]) {
      await page.evaluate(
        (appearance) => (document.documentElement.dataset.appearance = appearance),
        appearance,
      );
      const { scrollWidth, clientWidth } = await note(page).evaluate((node) => ({
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
      }));
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
      await page.screenshot({ path: path.join(attempt, `private-note-${appearance}.png`) });
    }
  } finally {
    await noteNative.dispose();
  }
  await app.close();
  app = undefined;
  page = await start();
  await selectProject(page, otherTitle);
  await expect(explorer(page).getByRole("button", { name: rowName })).toHaveCount(0);
  await selectProject(page, originalTitle);
  await explorer(page).getByRole("button", { name: rowName }).press("Enter");
  await expect(noteBody(page)).toHaveValue("First window text.");
  await expect(note(page)).toContainText(text("privateNote.savedRevision", { number: "3" }));
  record("private-note-no-corpus-two-window-conflict-reflow-restart-and-project-scope");

  // Close project detaches one window through the real pending-work guards and native menu;
  // Open project shows the selector list, and startup still restores the last opened project.
  const selector = (window) => window.locator(".project-selector-button");
  const composer = (window) => window.locator(".workspace-chat textarea");
  const leaveNotes = (window) =>
    window.locator("dialog[open]", { hasText: text("privateNote.leaveTitle") });
  async function menuCommand(window, id) {
    const native = await app.browserWindow(window);
    const windowId = await native.evaluate((target) => {
      target.focus();
      return target.id;
    });
    await native.dispose();
    await expect
      .poll(() =>
        app.evaluate(
          ({ Menu }, command) => Menu.getApplicationMenu()?.getMenuItemById(command)?.enabled,
          id,
        ),
      )
      .toBe(true);
    await app.evaluate(
      ({ Menu, BrowserWindow }, [command, target]) => {
        const owner = BrowserWindow.fromId(target);
        Menu.getApplicationMenu().getMenuItemById(command).click({}, owner, owner.webContents);
      },
      [id, windowId],
    );
  }
  const openedCloseWindow = app.waitForEvent("window");
  await page.evaluate(() => window.ohtia.bootstrap.newWindow());
  const closeWindow = await openedCloseWindow;
  // The other window opens another project, so the last-opened order has a competitor.
  await selectProject(closeWindow, otherTitle);
  await composer(page).fill("Unsent while closing");
  await noteBody(page).fill("Pending close text");
  await menuCommand(page, "project.close");
  await expect(leaveNotes(page)).toBeVisible();
  await button(leaveNotes(page), "privateNote.keepEditing").press("Enter");
  await expect(leaveNotes(page)).toHaveCount(0);
  await expect(selector(page).locator("bdi")).toHaveText(originalTitle);
  await expect(noteBody(page)).toHaveValue("Pending close text");
  await menuCommand(page, "project.close");
  await button(leaveNotes(page), "privateNote.discardLeave").press("Enter");
  await expect(selector(page)).toContainText(text("workspace.noProject"));
  await expect(selector(page)).toBeFocused();
  await expect(page.getByText(text("workspace.explorerEmpty"), { exact: true })).toBeVisible();
  await expect(selector(closeWindow).locator("bdi")).toHaveText(otherTitle);
  await menuCommand(page, "project.open");
  await expect(selector(page)).toHaveAttribute("aria-expanded", "true");
  await page
    .getByRole("option")
    .filter({ has: page.getByText(originalTitle, { exact: true }) })
    .click();
  await expect(selector(page).locator("bdi")).toHaveText(originalTitle);
  await expect(composer(page)).toHaveValue("Unsent while closing");
  // The other window records a fresher opening; closing the first window's project must not
  // record anything, so startup restores the other window's project.
  await selectProject(closeWindow, originalTitle);
  await selectProject(closeWindow, otherTitle);
  await menuCommand(page, "project.close");
  await expect(selector(page)).toContainText(text("workspace.noProject"));
  await app.close();
  app = undefined;
  page = await start();
  await expect(selector(page).locator("bdi")).toHaveText(otherTitle);
  record("close-project-window-scope-guards-open-selector-and-restart-restore");
} catch (error) {
  // Keep the failing window's state with the evidence.
  for (const [index, window] of (app?.windows() ?? []).entries())
    await window
      .screenshot({ path: path.join(attempt, `failure-${String(index)}.png`) })
      .catch(() => {});
  throw error;
} finally {
  if (app) await app.close();
  fs.writeFileSync(path.join(attempt, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n");
}
