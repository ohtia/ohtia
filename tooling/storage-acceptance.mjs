// Non-shipping native acceptance; each run retains complete failed and passing observations.
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { _electron, expect } from "@playwright/test";
import { openWorkspaceSettings, verifyWorkspaceComposition } from "./command-workspace.mjs";
import {
  createProjectRenameFixture,
  confirmProjectRenameFixture,
  verifyPackagedProjectRename,
} from "./project-rename-acceptance.mjs";
import { verifyPackagedThesisProfile } from "./thesis-profile-acceptance.mjs";
import { verifyPackagedSettings } from "./settings-acceptance.mjs";
import { runStorageComponent } from "./storage-component-runner.mjs";
import {
  verifyMissingLocatedDatabase,
  waitForReplacedLocalePublication,
} from "./storage-native-recovery.mjs";
import { installStorageNoticeHold, waitForHeldStorageNotice } from "./storage-opening-notice.mjs";
import {
  recordNativeFailure,
  withNativeFailureObservation,
} from "./native-failure-observation.mjs";
import { setNativeViewport } from "./design-viewport.mjs";
import { withCommandCleanup } from "./command-native-focus.mjs";
import { pseudolocalize } from "./pseudolocalization.mjs";
import { admittedLaunch } from "./desktop-launch.mjs";
import { recordReadyNativeProcesses } from "./desktop-native-observation.mjs";
import { verifyStableSentinels } from "../packages/main/dist/index.js";
import {
  message,
  portLimits,
  supportedLocales,
  localeAutonyms,
} from "../packages/contracts/dist/index.js";

const [profileFile, prepared, output] = process.argv.slice(2);
if (!profileFile || !prepared || !output)
  throw new Error("Use storage:test <profile.json> <prepared-runtime> <new-evidence-directory>.");
const launch = admittedLaunch(profileFile, prepared);
const inventory = JSON.parse(
  fs.readFileSync(new URL("../config/desktop/storage-cases.json", import.meta.url)),
);
for (const field of ["component_cases", "graphical_cases", "interruption_points"])
  if (
    !Array.isArray(inventory[field]) ||
    !inventory[field].length ||
    new Set(inventory[field]).size !== inventory[field].length
  )
    throw new Error("Invalid required storage case inventory.");
if (
  !path.isAbsolute(output) ||
  !output.startsWith(launch.profile.scratch_root + path.sep) ||
  fs.existsSync(output)
)
  throw new Error("A new isolated evidence directory is required.");
fs.mkdirSync(output);
const receipt = {
  version: 1,
  artifact: createHash("sha256")
    .update(fs.readFileSync(path.join(prepared, "prepared.json")))
    .digest("hex"),
  cases: [],
  limitations: [
    "Manual assistive and human linguistic acceptance are separate.",
    "Instrumented failure cases are distinct from ordinary native execution and physical power loss.",
  ],
};
let phase = "initialization";
let failureSelector = null;
function enterPhase(name, selector = null) {
  phase = name;
  failureSelector = selector;
}
function record(id, observed) {
  receipt.cases.push({ id, result: "pass", observed });
  enterPhase(`after-${id}`);
  fs.writeFileSync(
    path.join(output, "storage-receipt.json"),
    JSON.stringify(receipt, null, 2) + "\n",
  );
}
function persistReceipt() {
  fs.writeFileSync(
    path.join(output, "storage-receipt.json"),
    JSON.stringify(receipt, null, 2) + "\n",
  );
}
const failureMetadata = () => ({ phase, selector: failureSelector });
const reportFailure = (error) =>
  recordNativeFailure(receipt, error, application, failureMetadata(), persistReceipt);
const observeFailure = (operation, overrides = {}) =>
  withNativeFailureObservation(
    () => application,
    () => ({ ...failureMetadata(), ...overrides }),
    operation,
    reportFailure,
  );
let application;
let openingObserved = false;
/** Keep locale and storage checks on the actual window, without persistent emulation. */
async function resizeNativeViewport(page, size) {
  const nativeWindow = await application.browserWindow(page);
  return withCommandCleanup(
    () => observeFailure(() => setNativeViewport(page, nativeWindow, { ...size, zoomFactor: 1 })),
    () => observeFailure(() => nativeWindow.dispose(), { phase: "dispose-native-viewport-handle" }),
  );
}

async function start() {
  enterPhase("launch-application");
  application = await _electron.launch({
    executablePath: launch.executable,
    args: [launch.app, ...launch.args],
    env: { ...launch.env, OHTIA_RUNTIME_ACCEPTANCE: "1" },
    chromiumSandbox: true,
    bypassCSP: false,
    timeout: 20000,
    artifactsDir: output,
  });
  enterPhase("wait-first-window");
  const page = await application.firstWindow();
  enterPhase("wait-workspace", ".workspace-window");
  await expect(page.locator(".workspace-window")).toBeVisible();
  enterPhase("wait-service-ready");
  await expect
    .poll(async () => (await page.evaluate(() => window.ohtia.foundation.readStatus().result)).ok, {
      timeout: portLimits.service_start_ms,
    })
    .toBe(true);
  enterPhase("observe-ready-native-processes");
  await recordReadyNativeProcesses(application, output);
  return page;
}
async function holdNextStorageNotice() {
  await application.evaluate(installStorageNoticeHold);
}

async function open(page, expected = "storage_ready") {
  enterPhase("read-storage-opening-state");
  const snapshot = await page.evaluate(() => window.ohtia.bootstrap.read());
  const observeOpening = !openingObserved && expected === "storage_ready";
  if (observeOpening) {
    enterPhase("hold-opening-notice");
    await holdNextStorageNotice();
  }
  enterPhase("request-open-storage", 'section[aria-labelledby="location-title"] button');
  await page
    .getByRole("button", { name: message(snapshot.locale, "open_storage"), exact: true })
    .click();
  if (observeOpening) {
    enterPhase("wait-held-opening-notice");
    expect(
      await waitForHeldStorageNotice(application),
      "Storage notice must be held within 5000 ms",
    ).toBe(true);
    enterPhase("assert-opening-gate", "#location-state");
    await expect(page.locator("#location-state")).toHaveText(
      message(snapshot.locale, "storage_opening"),
    );
    await expect(page.locator("#location-state")).toBeFocused();
    await expect(
      page.getByRole("button", { name: message(snapshot.locale, "retry"), exact: true }).last(),
    ).toBeDisabled();
    const attempts = await page.evaluate(() =>
      Promise.all([
        window.ohtia.bootstrap.retryService(),
        window.ohtia.bootstrap.openStorage(),
        window.ohtia.bootstrap.restoreCheckpoint("19dfd574-ee10-4aef-935c-c66afbf0cb6a"),
      ]),
    );
    expect(attempts.map((value) => value.state)).toEqual([
      "storage_opening",
      "storage_opening",
      "storage_opening",
    ]);
    await application.evaluate(() => {
      globalThis.__releaseStorageNotice();
      delete globalThis.__releaseStorageNotice;
      delete globalThis.__storageNoticeHeld;
    });
    openingObserved = true;
    record("opening-remains-gated-and-focused", {
      delayedStorageNotice: true,
      pendingActionsRejected: true,
      focusOnPersistentNotice: true,
      mechanism:
        "non-shipping main test peer holds one real utility outcome; no simulated filesystem latency",
    });
  }
  enterPhase(`wait-storage-${expected}`, "#location-state");
  await expect
    .poll(async () => (await page.evaluate(() => window.ohtia.bootstrap.read())).state, {
      timeout: 20000,
    })
    .toBe(expected);
  if (expected === "storage_ready") {
    enterPhase("verify-storage-engine");
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.ohtia.foundation.readStatus().result)).value?.engine,
      )
      .toBe("verified");
  }
  return (await page.evaluate(() => window.ohtia.bootstrap.read())).locale;
}
async function component(mode, directory, expectedInterruption = false) {
  enterPhase(`component-${mode}`);
  const helper = fileURLToPath(new URL("./storage-native-cases.mjs", import.meta.url));
  return application.evaluate(runStorageComponent, {
    helper,
    args: [profileFile, launch.app, directory, mode],
    mode,
    interrupted: expectedInterruption,
    caseIds: mode === "cases" ? inventory.component_cases : [],
    scratch: launch.profile.scratch_root,
    env: launch.env,
  });
}
const everyoneSid = "*S-1-1-0";

function windowsStorageAcl(cwd, args) {
  const icacls = path.join(launch.env.SystemRoot, "System32", "icacls.exe");
  return execFileSync(icacls, args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
    maxBuffer: 32_768,
    windowsHide: true,
  });
}

function denyWindowsStorageRead(acl, original) {
  acl(["/deny", `${everyoneSid}:(RD)`]);
  assert.ok(!acl().equals(original), "The fixture read-deny rule is missing.");
}

async function withWindowsLocatorReadDenied(locator, operation) {
  // A same-volume move retains the original record and its ACL.
  const { dev, ino } = fs.statSync(locator, { bigint: true });
  const scratch = fs.mkdtempSync(path.join(path.dirname(locator), ".storage-read-acl-"));
  const saved = path.join(scratch, "original.json");
  const denied = path.join(scratch, "denied.json");
  let originalMoved = false;
  return withCommandCleanup(
    async () => {
      fs.copyFileSync(locator, denied, fs.constants.COPYFILE_EXCL);
      const acl = (args = []) => windowsStorageAcl(scratch, [path.basename(denied), ...args]);
      denyWindowsStorageRead(acl, acl());
      fs.renameSync(locator, saved);
      originalMoved = true;
      await withCommandCleanup(
        async () => {
          fs.renameSync(denied, locator);
          await operation();
        },
        () => {
          fs.renameSync(saved, locator);
          originalMoved = false;
          const restored = fs.statSync(locator, { bigint: true });
          assert.ok(
            restored.dev === dev && restored.ino === ino,
            "The fixture must restore the original locator file.",
          );
        },
      );
    },
    () => {
      if (!originalMoved) fs.rmSync(scratch, { recursive: true, force: true });
    },
  );
}

async function withStorageReadDenied(target, operation) {
  if (process.platform !== "win32") {
    const mode = fs.statSync(target).mode & 0o777;
    return withCommandCleanup(
      async () => {
        fs.chmodSync(target, mode & ~0o444);
        await operation();
      },
      () => fs.chmodSync(target, mode),
    );
  }
  if (fs.statSync(target).isFile()) return withWindowsLocatorReadDenied(target, operation);

  // The admitted directory stays in place while the test temporarily denies listing.
  const powershell = path.join(
    launch.env.SystemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const helper = fileURLToPath(new URL("./windows-storage-acl.ps1", import.meta.url));
  const scratch = fs.mkdtempSync(path.join(launch.profile.scratch_root, "storage-read-acl-"));
  const saved = path.join(scratch, "original.acl");
  const acl = (action) =>
    execFileSync(
      powershell,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "RemoteSigned",
        "-File",
        helper,
        action,
        target,
        saved,
      ],
      { stdio: ["ignore", "pipe", "pipe"], timeout: 45_000, windowsHide: true },
    );
  return withCommandCleanup(
    async () => {
      acl("deny");
      await operation();
    },
    () => {
      if (fs.existsSync(saved)) acl("restore");
      fs.rmSync(scratch, { recursive: true, force: true });
    },
  );
}
async function verifyManagedStoreLocation(page, locale) {
  const directory = launch.profile.research_root;
  const locator = path.join(
    launch.profile.configuration_root,
    "Ohtia",
    "settings",
    "data-location.json",
  );
  const original = fs.readFileSync(locator);
  const dialog = page.getByRole("dialog", { name: message(locale, "settings.title"), exact: true });
  const title = message(locale, "location");
  const heading = dialog.getByRole("heading", { name: title, exact: true });
  const status = dialog.locator(".settings-page:not([hidden]) [role=status]");
  const check = dialog.getByRole("button", {
    name: message(locale, "settings.storage.check"),
    exact: true,
  });
  const shownPath = dialog.locator(".managed-store-directory");
  const read = () => page.evaluate(() => window.ohtia.foundation.readManagedStoreLocation().result);
  const available = { ok: true, value: { state: "available", directory } };
  const refused = (reason) => ({ ok: true, value: { state: "unavailable", reason } });
  const assertReason = async (reason, text = reason) => {
    expect(await read()).toEqual(refused(reason));
    await page.keyboard.press("Enter");
    await expect(status).toHaveText(message(locale, text));
    await expect(shownPath).toHaveCount(0);
    await expect(check).toBeFocused();
  };

  await openWorkspaceSettings(page);
  const locationPage = dialog.getByRole("button", { name: title, exact: true });
  await locationPage.focus();
  await page.keyboard.press("Enter");
  await expect(locationPage).toBeFocused();
  await expect(heading).toBeVisible();
  await expect(shownPath).toHaveText(directory);
  await expect(dialog.getByText(message(locale, "settings.storage.sensitivity"))).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(
    dialog.getByRole("button", { name: message(locale, "settings.updates"), exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    dialog.getByRole("button", { name: message(locale, "diagnostics.title"), exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    dialog.getByRole("button", { name: message(locale, "migration_recovery"), exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(check).toBeFocused();
  expect(await read()).toEqual(available);

  const size = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  await withCommandCleanup(
    async () => {
      await resizeNativeViewport(page, { width: 320, height: 600 });
      for (const [colorScheme, forcedColors] of [
        ["light", "none"],
        ["dark", "none"],
        ["light", "active"],
      ]) {
        await page.emulateMedia({ colorScheme, forcedColors });
        await expect(shownPath).toBeVisible();
        expect(
          await dialog
            .locator(".settings-content")
            .evaluate((el) => el.scrollWidth <= el.clientWidth),
        ).toBe(true);
        await expect(check).toBeFocused();
      }
    },
    async () => {
      await page.emulateMedia({ colorScheme: null, forcedColors: null });
      await resizeNativeViewport(page, size);
    },
  );

  await withCommandCleanup(
    async () => {
      fs.unlinkSync(locator);
      await assertReason("missing", "settings.storage.locatorMissing");
      expect(fs.existsSync(locator)).toBe(false);

      const records = [
        ["{", "locator_invalid"],
        [
          JSON.stringify({
            version: 1,
            data_directory: `${directory}${path.sep}..${path.sep}${path.basename(directory)}`,
          }),
          "path_rejected",
        ],
        [
          JSON.stringify({ version: 1, data_directory: launch.profile.stable_roots.store.root }),
          "path_rejected",
        ],
      ];
      for (const [record, reason] of records) {
        fs.writeFileSync(locator, record, { mode: 0o600 });
        await assertReason(reason);
        expect(fs.readFileSync(locator, "utf8")).toBe(record);
      }
    },
    () => fs.writeFileSync(locator, original, { mode: 0o600 }),
  );

  for (const [phase, target, reason, text, probe] of [
    [
      "deny-managed-store-locator-read",
      locator,
      "locator_unreadable",
      "locator_unreadable",
      () => fs.readFileSync(locator),
    ],
    [
      "deny-managed-store-directory-list",
      directory,
      "location_display_unavailable",
      "settings.storage.unavailable",
      () => fs.opendirSync(directory).closeSync(),
    ],
  ]) {
    enterPhase(`${phase}-before`, ".settings-dialog[open]");
    probe();
    enterPhase(`${phase}-prepare`, ".settings-dialog[open]");
    await withStorageReadDenied(target, async () => {
      enterPhase(phase, ".settings-dialog[open]");
      assert.throws(
        probe,
        (error) => {
          assert.ok(
            error.code === "EACCES" || error.code === "EPERM",
            `Unexpected read error in ${phase} (${error.code ?? "no code"}).`,
          );
          return true;
        },
        `The fixture must deny the expected read in ${phase}.`,
      );
      await assertReason(reason, text);
    });
    enterPhase(`${phase}-restored`, ".settings-dialog[open]");
    probe();
    expect(await read()).toEqual(available);
  }
  enterPhase("inspect-managed-store-location", ".settings-dialog[open]");
  await page.keyboard.press("Enter");
  await expect(shownPath).toHaveText(directory);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(fs.readFileSync(locator)).toEqual(original);
  verifyStableSentinels(launch.profile);
}

try {
  let page = await start();
  const beforeAdmission = await page.evaluate(
    () => window.ohtia.foundation.readManagedStoreLocation().result,
  );
  expect(beforeAdmission.ok).toBe(true);
  expect(beforeAdmission.value.state).toBe("unavailable");
  expect(beforeAdmission.value).not.toHaveProperty("directory");
  const locale = await open(page);
  const text = (key) => message(locale, key);
  enterPhase("inspect-managed-store-location", ".settings-dialog[open]");
  const unqualified = path.join(output, "unqualified");
  fs.mkdirSync(unqualified);
  const unqualifiedFile = path.join(unqualified, "runtime-profile.json");
  fs.writeFileSync(
    unqualifiedFile,
    JSON.stringify({
      ...launch.profile,
      manual_checks: { ...launch.profile.manual_checks, local_owned_unsynchronized_volumes: false },
    }),
    { flag: "wx", mode: 0o600 },
  );
  expect(() => admittedLaunch(unqualifiedFile, prepared)).toThrow(/Isolation admission refused/);
  await verifyManagedStoreLocation(page, locale);
  record("inspect-managed-store-location", {
    unqualifiedProfileRejectedBeforeLaunch: true,
    unavailableBeforeAdmission: true,
    matchesAdmittedNativeDirectory: true,
    refusedLocators: ["missing", "malformed", "noncanonical", "alternate", "read-denied"],
    unreadableResearchDirectoryRefused: true,
    stableSentinelsUnchanged: true,
    keyboardAndNarrowReflow: true,
    media: ["light", "dark", "forced-colors"],
  });
  enterPhase("subscribe-appearance");
  await page.evaluate(async () => {
    window.__storageAppearanceEvents = [];
    window.__storageAppearanceSubscription = window.ohtia.foundation.subscribeAppearance(
      (notice) => {
        window.__storageAppearanceEvents.push(notice);
      },
    );
    const ready = await window.__storageAppearanceSubscription.ready;
    if (!ready.ok) throw new Error("Appearance subscription failed.");
  });
  enterPhase("read-initial-appearance");
  const before = await page.evaluate(() => window.ohtia.foundation.readAppearance().result);
  expect(before.ok).toBe(true);
  const selected = before.value.value === "dark" ? "light" : "dark";
  enterPhase("open-settings", ".settings-dialog[open]");
  await openWorkspaceSettings(page);
  await expect(
    page.getByRole("dialog", { name: text("settings.title"), exact: true }),
  ).toBeVisible();
  const control = page.locator('input[type="radio"][value="system"]');
  await expect(control).toBeEnabled();
  enterPhase("save-appearance", `input[type="radio"][value="${selected}"]`);
  await page.locator(`input[type="radio"][value="${selected}"]`).check();
  await expect
    .poll(
      async () =>
        (await page.evaluate(() => window.ohtia.foundation.readAppearance().result)).value?.value,
    )
    .toBe(selected);
  const saved = await page.evaluate(() => window.ohtia.foundation.readAppearance().result);
  expect(saved.value.revision).toBe(before.value.revision + 1);
  record("graphical-persisted-appearance", { before, saved });
  enterPhase("reconcile-lost-appearance-response");
  const operationId = `native-${randomUUID()}`;
  const changed = selected === "dark" ? "light" : "dark";
  await application.evaluate(({ BrowserWindow }, operation) => {
    const frame = BrowserWindow.getAllWindows()[0].webContents.mainFrame;
    const original = frame.send;
    globalThis.__restoreStorageReply = () => {
      frame.send = original;
    };
    frame.send = function (channel, text) {
      if (typeof text === "string") {
        const value = JSON.parse(text);
        if (
          value.kind === "result" &&
          value.operation === "appearance.replace" &&
          value.operationId === operation
        )
          return;
      }
      return original.call(this, channel, text);
    };
  }, operationId);
  const uncertain = await page.evaluate(
    async (command) => window.ohtia.foundation.replaceAppearance(command).result,
    { operationId, expectedRevision: saved.value.revision, value: changed },
  );
  expect(uncertain).toMatchObject({ ok: false, error: { code: "uncertain" } });
  await application.evaluate(() => {
    globalThis.__restoreStorageReply();
    delete globalThis.__restoreStorageReply;
  });
  const recovered = await page.evaluate(
    async (operation) => window.ohtia.foundation.readAppearanceReceipt(operation).result,
    operationId,
  );
  expect(recovered).toMatchObject({
    ok: true,
    value: {
      state: "recorded",
      outcome: { ok: true, value: { value: changed, revision: saved.value.revision + 1 } },
    },
  });
  record("lost-response-reconciled-without-replay", { uncertain, recovered });
  enterPhase("replay-appearance-command");
  const replay = await page.evaluate(
    async (command) => window.ohtia.foundation.replaceAppearance(command).result,
    { operationId, expectedRevision: saved.value.revision, value: changed },
  );
  expect(replay).toEqual(recovered.value.outcome);
  const events = await page.evaluate(() => {
    const values = window.__storageAppearanceEvents;
    window.__storageAppearanceSubscription.dispose();
    return values;
  });
  expect(events.every((event) => event.ok)).toBe(true);
  expect(events.map((event) => event.value.revision)).toEqual([
    before.value.revision,
    saved.value.revision,
    saved.value.revision + 1,
  ]);
  record("ipc-replay-preserves-subscription", { replay, events });
  enterPhase("open-second-window");
  await page.evaluate(() => window.ohtia.bootstrap.newWindow());
  await expect.poll(() => application.windows().length).toBe(2);
  const second = application.windows().find((window) => window !== page);
  await expect
    .poll(
      async () =>
        (await second.evaluate(() => window.ohtia.foundation.readAppearance().result)).value?.value,
    )
    .toBe(changed);
  // Exercise the language owner through the actual packaged bridge and existing isolated store.
  enterPhase("read-initial-locale", 'select[aria-describedby="language-help"]');
  const language = page.locator('select[aria-describedby="language-help"]');
  const initialLanguage = await page.evaluate(() => window.ohtia.foundation.readLocale().result);
  expect(initialLanguage.ok).toBe(true);
  await expect(language.locator("option")).toHaveCount(26);
  // WCAG 2.2 SC 1.3.5 input purpose beside the packaged accessible name and description.
  await expect(language).toHaveAttribute("autocomplete", "language");
  await expect(language).toHaveAccessibleName(
    message(initialLanguage.value.effectiveLocale, "settings.language.title"),
  );
  await expect(language).toHaveAccessibleDescription(
    message(initialLanguage.value.effectiveLocale, "settings.language.help"),
  );
  await page.evaluate(() => {
    const draft = document.createElement("textarea");
    draft.id = "locale-preservation-fixture";
    draft.value = "Synthetic researcher draft 연구 초안";
    document.querySelector(".settings-content").append(draft);
    window.__localeInput = draft;
  });
  for (const choice of supportedLocales) {
    enterPhase(`verify-locale-${choice}`, 'select[aria-describedby="language-help"]');
    await language.focus();
    await language.selectOption(choice);
    await expect(language).toBeFocused();
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.ohtia.foundation.readLocale().result)).value
            ?.effectiveLocale,
      )
      .toBe(choice);
    await expect(page.locator("html")).toHaveAttribute("lang", choice);
    await expect(second.locator("html")).toHaveAttribute("lang", choice);
    await expect(language.locator(`option[value="${choice}"]`)).toHaveAttribute("lang", choice);
    await expect(language.locator(`option[value="${choice}"]`)).toHaveText(
      localeAutonyms[choice].label,
    );
    await expect(page.locator("#language-title")).toHaveText(
      message(choice, "settings.language.title"),
    );
    for (const width of [320, 600, 1024, 1280]) {
      await resizeNativeViewport(page, { width, height: 600 });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
    }
  }
  enterPhase("verify-pseudolocale-reflow", ".application-workspace main");
  const workspaceMain = page.locator(".application-workspace main");
  await expect(workspaceMain).toHaveCount(1);
  await expect(workspaceMain).toBeVisible();
  const renderedTexts = await workspaceMain.evaluate((element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const values = [];
    while (walker.nextNode())
      if (walker.currentNode.textContent.trim()) values.push(walker.currentNode.textContent);
    return values;
  });
  await workspaceMain.evaluate((element, expanded) => {
    const clone = element.cloneNode(true);
    for (const element of clone.querySelectorAll("[id]")) element.removeAttribute("id");
    clone.id = "locale-pseudo-fixture";
    clone.setAttribute("aria-hidden", "true");
    const walker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
    let index = 0;
    while (walker.nextNode())
      if (walker.currentNode.textContent.trim()) walker.currentNode.textContent = expanded[index++];
    document.body.append(clone);
  }, renderedTexts.map(pseudolocalize));
  for (const width of [320, 600, 1024, 1280]) {
    await resizeNativeViewport(page, { width, height: 600 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  }
  await resizeNativeViewport(page, { width: 320, height: 600 });
  await page.screenshot({ path: path.join(output, "locale-pseudo-320.png"), fullPage: true });
  await page.locator("#locale-pseudo-fixture").evaluate((element) => element.remove());
  await page.locator("#locale-preservation-fixture").focus();
  enterPhase("restore-and-verify-locale");
  const currentLanguage = await page.evaluate(() => window.ohtia.foundation.readLocale().result);
  const localeOperationId = randomUUID();
  const languageCommand = {
    operationId: localeOperationId,
    expectedRevision: currentLanguage.value.record.revision,
    value: initialLanguage.value.record.value,
  };
  const restoredLanguage = await page.evaluate(
    (command) => window.ohtia.foundation.replaceLocale(command).result,
    languageCommand,
  );
  expect(restoredLanguage.ok).toBe(true);
  expect(
    await page.evaluate(
      (command) => window.ohtia.foundation.replaceLocale(command).result,
      languageCommand,
    ),
  ).toEqual(restoredLanguage);
  expect(
    await page.evaluate(
      (id) => window.ohtia.foundation.readLocaleReceipt(id).result,
      localeOperationId,
    ),
  ).toEqual({ ok: true, value: { state: "recorded", outcome: restoredLanguage } });
  const staleLanguage = await page.evaluate(
    (command) => window.ohtia.foundation.replaceLocale(command).result,
    { ...languageCommand, operationId: randomUUID() },
  );
  expect(staleLanguage).toMatchObject({ ok: false, error: { code: "stale_revision" } });
  await expect(page.locator("html")).toHaveAttribute("lang", initialLanguage.value.effectiveLocale);
  await expect(second.locator("html")).toHaveAttribute(
    "lang",
    initialLanguage.value.effectiveLocale,
  );
  expect(
    await page.evaluate(() => ({
      same: window.__localeInput === document.getElementById("locale-preservation-fixture"),
      value: window.__localeInput.value,
      focused: document.activeElement === window.__localeInput,
    })),
  ).toEqual({ same: true, value: "Synthetic researcher draft 연구 초안", focused: true });
  const languageTree = await page.locator("body").ariaSnapshot();
  expect(languageTree).toContain(
    message(initialLanguage.value.effectiveLocale, "settings.language.title"),
  );
  await page.locator("#locale-preservation-fixture").evaluate((element) => element.remove());
  record("graphical-persisted-locale", {
    locales: [...supportedLocales],
    widths: [320, 600, 1024, 1280],
    viewport: "Native content sizes at actual zoom, without viewport emulation.",
    restoredLanguage,
    staleLanguage,
    tree: languageTree,
    inputFixture: "synthetic textarea, not project-switch qualification",
    pseudolocalization: "separate synthetic layout clone with at least 40 percent text expansion",
  });
  enterPhase("packaged-settings-presentation", ".settings-dialog[open]");
  record(
    "packaged-settings-presentation",
    await verifyPackagedSettings(application, page, second, output, reportFailure),
  );
  enterPhase("prepare-utility-replacement", 'input[type="radio"][value="system"]');
  // Keep both documents and the first window's draft through utility replacement.
  await control.check();
  for (const retained of [page, second]) {
    await retained.evaluate(() => {
      window.__storageDocumentMarker = "retained";
    });
  }
  enterPhase("replace-utility");
  const processes = await application.evaluate(({ app }) => app.getAppMetrics());
  const services = processes.filter(
    (value) => value.type === "Utility" && value.name === "Ohtia data service",
  );
  expect(services).toHaveLength(1);
  process.kill(services[0].pid, "SIGKILL");
  await expect
    .poll(async () => (await page.evaluate(() => window.ohtia.foundation.readStatus().result)).ok)
    .toBe(false);
  await page.evaluate(() => window.ohtia.bootstrap.retryService());
  enterPhase("wait-replaced-utility-locale-publication", "html");
  await waitForReplacedLocalePublication(
    page,
    second,
    initialLanguage.value.serviceGeneration,
    (observed) => record("utility-locale-recovery-publication", observed),
  );
  enterPhase("verify-retained-appearance", 'input[type="radio"][value="system"]');
  await expect(control).toBeChecked();
  enterPhase("verify-replaced-utility-locale", 'select[aria-describedby="language-help"]');
  await expect(language).toHaveAttribute("aria-disabled", "false");
  await language.selectOption("es-AR");
  await expect(page.locator("html")).toHaveAttribute("lang", "es-AR");
  await expect(second.locator("html")).toHaveAttribute("lang", "es-AR");
  await expect(language).toHaveAttribute("aria-disabled", "false");
  await language.selectOption(initialLanguage.value.record.value);
  await expect(page.locator("html")).toHaveAttribute("lang", initialLanguage.value.effectiveLocale);
  await expect(second.locator("html")).toHaveAttribute(
    "lang",
    initialLanguage.value.effectiveLocale,
  );
  for (const retained of [page, second])
    expect(await retained.evaluate(() => window.__storageDocumentMarker)).toBe("retained");
  record("utility-retry-preserves-input-and-document", {
    retainedValue: "system",
    processes,
    localePropagationAfterReplacement: true,
  });
  enterPhase("verify-keyboard-reflow", ".settings-dialog[open]");
  await expect(page.locator("#location-state")).toHaveText(text("storage_ready"));
  await resizeNativeViewport(page, { width: 320, height: 600 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  enterPhase("focus-appearance-after-reflow", 'input[type="radio"][value="system"]');
  await control.focus();
  await expect(control).toBeFocused();
  const tree = await page.locator("body").ariaSnapshot();
  expect(tree).toContain("combobox");
  expect(tree).toContain("button");
  await page.screenshot({ path: path.join(output, "storage-320.png"), fullPage: true });
  record("keyboard-reflow-accessibility", { tree });
  const cases = await component("cases", path.join(output, "components"));
  const complete = cases.messages.find((value) => value.kind === "complete");
  const failed = cases.messages.find((value) => value.kind === "failed");
  const failures = (failed ?? complete)?.results.filter((value) => value.result !== "pass");
  expect(cases.code, JSON.stringify({ error: failed?.error, cases: failures })).toBe(0);
  expect(complete).toBeDefined();
  expect(complete.results.every((value) => value.result === "pass")).toBe(true);
  expect(complete.results.map((value) => value.id).sort()).toEqual(
    [...inventory.component_cases].sort(),
  );
  record("packaged-native-storage-cases", complete);
  for (const boundary of inventory.interruption_points) {
    const directory = path.join(output, `interruption-${boundary}`);
    const interrupted = await component(`interrupt-${boundary}`, directory, true);
    expect(interrupted.paused).toBe(true);
    const inspected = await component(`inspect-${boundary}`, directory);
    expect(inspected.code).toBe(0);
    expect(inspected.messages.some((value) => value.kind === "complete")).toBe(true);
    record(`process-interruption-${boundary}`, { interrupted, inspected });
  }
  enterPhase("verify-restart-persistence");
  const finalLanguage = await page.evaluate(() => window.ohtia.foundation.readLocale().result);
  const finalPresentation = await page.evaluate(
    () => window.ohtia.foundation.readPresentation().result,
  );
  const final = await page.evaluate(() => window.ohtia.foundation.readAppearance().result);
  const checkpointRoot = path.join(launch.profile.research_root, "recovery/migrations");
  const priorCheckpoints = fs.readdirSync(checkpointRoot).sort();
  const settings = path.join(launch.profile.configuration_root, "Ohtia", "settings");
  const locatorFiles = () => fs.readdirSync(settings).sort();
  const priorLocatorFiles = locatorFiles();
  await application.close();
  application = undefined;
  verifyStableSentinels(launch.profile);
  page = await start();
  await open(page);
  enterPhase("verify-restarted-preferences");
  expect(await page.evaluate(() => window.ohtia.foundation.readAppearance().result)).toEqual(final);
  expect(fs.readdirSync(checkpointRoot).sort()).toEqual(priorCheckpoints);
  expect(locatorFiles()).toEqual(priorLocatorFiles);
  const restartedLanguage = await page.evaluate(() => window.ohtia.foundation.readLocale().result);
  const restartedPresentation = await page.evaluate(
    () => window.ohtia.foundation.readPresentation().result,
  );
  expect(restartedPresentation).toMatchObject({
    ok: true,
    value: {
      appearance: finalPresentation.value.appearance,
      character: finalPresentation.value.character,
      zoom: finalPresentation.value.zoom,
    },
  });
  expect(restartedPresentation.value.serviceGeneration).not.toBe(
    finalPresentation.value.serviceGeneration,
  );
  expect(restartedLanguage).toMatchObject({
    ok: true,
    value: {
      record: finalLanguage.value.record,
      systemLocale: finalLanguage.value.systemLocale,
      effectiveLocale: finalLanguage.value.effectiveLocale,
    },
  });
  expect(restartedLanguage.value.serviceGeneration).not.toBe(finalLanguage.value.serviceGeneration);
  record("application-restart-and-current-no-checkpoint", {
    final,
    finalLanguage,
    locatorRepublished: false,
  });
  await application.close();
  application = undefined;
  verifyStableSentinels(launch.profile);
  const locatorFile = path.join(settings, "data-location.json");
  const locatorBytes = fs.readFileSync(locatorFile);
  for (const corrected of ["located", "pending_create"]) {
    enterPhase(`prepare-locator-repair-${corrected}`);
    fs.writeFileSync(locatorFile, "{");
    page = await start();
    enterPhase(`assert-invalid-locator-${corrected}`, "#location-state");
    expect((await page.evaluate(() => window.ohtia.bootstrap.read())).state).toBe(
      "locator_invalid",
    );
    if (corrected === "located") fs.writeFileSync(locatorFile, locatorBytes);
    else fs.unlinkSync(locatorFile);
    enterPhase(`retry-locator-repair-${corrected}`, ".actions > button");
    const snapshot = await page.evaluate(() => window.ohtia.bootstrap.read());
    await page
      .getByRole("button", { name: message(snapshot.locale, "retry"), exact: true })
      .last()
      .click();
    enterPhase(`verify-locator-repair-${corrected}`, "#location-state");
    await expect
      .poll(async () => (await page.evaluate(() => window.ohtia.bootstrap.read())).state)
      .toBe(corrected);
    await open(page);
    enterPhase(`verify-repaired-locator-preferences-${corrected}`);
    expect(await page.evaluate(() => window.ohtia.foundation.readAppearance().result)).toEqual(
      final,
    );
    await application.close();
    application = undefined;
  }
  record("locator-repair-without-application-restart", {
    correctedStates: ["located", "pending_create"],
    previousValuePreserved: true,
  });
  enterPhase("verify-missing-located-database");
  // Remove only this test profile's synthetic database while every product connection is closed.
  const databaseFile = path.join(launch.profile.research_root, "ohtia.db3");
  record(
    "missing-located-database-blocked",
    await verifyMissingLocatedDatabase(databaseFile, {
      start,
      open,
      enterPhase,
      observeFailure,
      close: async () => {
        if (application) {
          await application.close();
          application = undefined;
        }
      },
    }),
  );
  enterPhase("prepare-unresolved-migration");
  // Synthetic unresolved-upgrade input is installed only while all product connections are closed.
  const operation = priorCheckpoints.find((name) => /^[0-9a-f-]{36}$/.test(name));
  const checkpointManifest = JSON.parse(
    fs.readFileSync(path.join(checkpointRoot, operation, "manifest.json")),
  );
  const gate = path.join(launch.profile.research_root, "migration-pending.json");
  const intent = {
    version: 1,
    operation,
    source: checkpointManifest.sourceRevision,
    target: checkpointManifest.targetRevision,
  };
  fs.writeFileSync(gate, JSON.stringify(intent), { flag: "wx", mode: 0o600 });
  page = await start();
  const recoveryLocale = await open(page, "recovery_required");
  enterPhase("retry-recovery", ".actions > button");
  await expect(page.locator("#location-state")).toBeFocused();
  await page
    .getByRole("button", { name: message(recoveryLocale, "retry"), exact: true })
    .last()
    .click();
  await expect
    .poll(async () => (await page.evaluate(() => window.ohtia.bootstrap.read())).state, {
      timeout: 20000,
    })
    .toBe("storage_ready");
  expect(await page.evaluate(() => window.ohtia.foundation.readAppearance().result)).toEqual(final);
  record("graphical-recovery-retry", {
    priorTargetPreserved: true,
    fixture: "synthetic unresolved intent bound to the verified checkpoint",
  });
  await application.close();
  application = undefined;
  fs.writeFileSync(gate, JSON.stringify(intent), { flag: "wx", mode: 0o600 });
  page = await start();
  await open(page, "recovery_required");
  enterPhase("restore-checkpoint", 'section[aria-labelledby="location-title"] button');
  await expect(page.locator(".application-workspace:visible")).toHaveCount(0);
  const startup = page.locator("[data-bootstrap-surface]");
  const review = startup.getByRole("button", {
    name: message(recoveryLocale, "restore_checkpoint"),
    exact: true,
  });
  const confirm = startup.getByRole("button", {
    name: message(recoveryLocale, "checkpoint_confirmation"),
    exact: true,
  });
  const cancel = startup.getByRole("button", {
    name: message(recoveryLocale, "checkpoint_cancel"),
    exact: true,
  });
  const projected = await page.evaluate(() => window.ohtia.bootstrap.read());
  expect(projected.checkpoint).toMatchObject({
    operation,
    sourceRevision: intent.source,
    targetRevision: intent.target,
    release: checkpointManifest.release,
    bytes: checkpointManifest.bytes,
  });
  expect(projected.checkpoint).not.toHaveProperty("sha256");
  const recoveryDialog = (window) =>
    window.getByRole("dialog", { name: message(recoveryLocale, "settings.title"), exact: true });
  const recoveryPage = (dialog) =>
    dialog.getByRole("button", {
      name: message(recoveryLocale, "migration_recovery"),
      exact: true,
    });
  const dialog = recoveryDialog(page);
  await resizeNativeViewport(page, { width: 320, height: 600 });
  await startup.locator('[data-command-id="settings.open"] button').click();
  await recoveryPage(dialog).press("Enter");
  const settingsReview = dialog.getByRole("button", {
    name: message(recoveryLocale, "restore_checkpoint"),
    exact: true,
  });
  await settingsReview.press("Enter");
  const settingsCancel = dialog.getByRole("button", {
    name: message(recoveryLocale, "checkpoint_cancel"),
    exact: true,
  });
  await expect(settingsCancel).toBeFocused();
  const settingsConfirmation = dialog.getByRole("group", {
    name: message(recoveryLocale, "checkpoint_confirmation"),
    exact: true,
  });
  await expect(
    settingsConfirmation.getByText(
      message(recoveryLocale, "checkpoint_identifier", { id: operation }),
    ),
  ).toBeVisible();
  for (const colorScheme of ["light", "dark"]) {
    for (const forcedColors of ["none", "active"]) {
      await page.emulateMedia({ colorScheme, forcedColors });
      await expect(settingsConfirmation).toBeVisible();
      await expect(settingsCancel).toBeFocused();
      expect(
        await settingsConfirmation.evaluate(
          (element) => element.scrollWidth <= element.clientWidth,
        ),
      ).toBe(true);
    }
  }
  await page.emulateMedia({ colorScheme: null, forcedColors: null });
  await page.keyboard.press("Escape");
  await expect(settingsReview).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  const stale = await page.evaluate(() =>
    window.ohtia.bootstrap.restoreCheckpoint("19dfd574-ee10-4aef-935c-c66afbf0cb6a"),
  );
  expect(stale).toMatchObject({ state: "recovery_required", notice: "recovery_stale" });
  await review.focus();
  await page.keyboard.press("Enter");
  await expect(cancel).toBeFocused();
  await expect(
    startup.getByText(message(recoveryLocale, "checkpoint_identifier", { id: operation })),
  ).toBeVisible();
  await expect(startup.getByText(message(recoveryLocale, "checkpoint_rollback"))).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(review).toBeFocused();
  await expect(confirm).toHaveCount(0);
  expect(await page.evaluate(() => window.ohtia.bootstrap.read())).toEqual(projected);
  await review.press("Enter");
  await expect(
    startup.getByRole("button", { name: message(recoveryLocale, "retry"), exact: true }),
  ).toBeDisabled();
  await confirm.press("Enter");
  await expect(page.locator("#location-state")).toBeFocused();
  await expect
    .poll(async () => (await page.evaluate(() => window.ohtia.bootstrap.read())).state, {
      timeout: 20000,
    })
    .toBe("checkpoint_restored");
  expect((await page.evaluate(() => window.ohtia.foundation.readAppearance().result)).ok).toBe(
    false,
  );
  const retained = fs.readdirSync(checkpointRoot).filter((name) => name.includes(".failed-"));
  expect(retained.length).toBeGreaterThan(0);
  enterPhase("interrupt-restored-checkpoint-admission", ".actions > button");
  await holdNextStorageNotice();
  await page
    .getByRole("button", { name: message(recoveryLocale, "retry"), exact: true })
    .last()
    .click();
  expect(
    await waitForHeldStorageNotice(application),
    "Storage notice must be held within 5000 ms",
  ).toBe(true);
  const interruptedPid = await application.evaluate(() => globalThis.__heldStoragePid);
  process.kill(interruptedPid, "SIGKILL");
  await application.evaluate(() => {
    delete globalThis.__releaseStorageNotice;
    delete globalThis.__heldStoragePid;
    delete globalThis.__storageNoticeHeld;
  });
  await expect
    .poll(async () => (await page.evaluate(() => window.ohtia.bootstrap.read())).state)
    .toBe("checkpoint_restored");
  expect((await page.evaluate(() => window.ohtia.foundation.readAppearance().result)).ok).toBe(
    false,
  );
  await expect(
    page.getByRole("button", { name: message(recoveryLocale, "restore_checkpoint"), exact: true }),
  ).toHaveCount(0);
  record("admission-crash-preserves-recovery-phase", {
    actualTerminatedPid: interruptedPid,
    retainedPhase: "checkpoint_restored",
    normalStorageAdmitted: false,
    boundary: "real child terminated before its held storage outcome reached main",
  });
  enterPhase("retry-after-admission-crash", ".actions > button");
  await page
    .getByRole("button", { name: message(recoveryLocale, "retry"), exact: true })
    .last()
    .click();
  await expect
    .poll(async () => (await page.evaluate(() => window.ohtia.bootstrap.read())).state, {
      timeout: 20000,
    })
    .toBe("storage_ready");
  enterPhase("verify-restored-checkpoint");
  const restored = await page.evaluate(() => window.ohtia.foundation.readAppearance().result);
  expect(restored).toMatchObject({
    ok: true,
    value: { revision: 0, value: "system", source: "default" },
  });
  await expect(page.locator(".workspace-skip")).toBeFocused();
  await application.close();
  application = undefined;
  page = await start();
  await open(page);
  expect(await page.evaluate(() => window.ohtia.foundation.readAppearance().result)).toEqual(
    restored,
  );
  enterPhase("open-settings", ".settings-dialog[open]");
  await openWorkspaceSettings(page);
  const reopenedSettings = recoveryDialog(page);
  await recoveryPage(reopenedSettings).click();
  await expect(
    reopenedSettings.getByText(message(recoveryLocale, "recovery_unavailable")),
  ).toBeVisible();
  await expect(
    reopenedSettings.getByRole("button", {
      name: message(recoveryLocale, "restore_checkpoint"),
      exact: true,
    }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await openWorkspaceSettings(page);
  enterPhase("restore-korean-locale", 'select[aria-describedby="language-help"]');
  const restoredLocale = "ko-KR";
  const restoredLocaleControl = page.locator('select[aria-describedby="language-help"]');
  await restoredLocaleControl.selectOption(restoredLocale);
  await expect(page.locator("html")).toHaveAttribute("lang", restoredLocale);
  await expect
    .poll(
      async () =>
        (await page.evaluate(() => window.ohtia.foundation.readLocale().result)).value?.record
          .value,
    )
    .toBe(restoredLocale);
  await resizeNativeViewport(page, { width: 320, height: 600 });
  enterPhase("capture-restored-korean-reflow", ".settings-dialog[open]");
  await page.screenshot({ path: path.join(output, "locale-ko-320.png"), fullPage: true });
  enterPhase("verify-integrated-application-root");
  record(
    "integrated-application-root",
    await verifyWorkspaceComposition(application, page, output, observeFailure),
  );
  record("graphical-checkpoint-restoration", {
    restored,
    sourceRevision: checkpointManifest.sourceRevision,
    projectedOperation: operation,
    explicitConfirmation: true,
    sameProjectionInSettings: true,
    settingsRecoveryUnavailableAfterAdmission: true,
    persistedAfterRestart: true,
    reflowAt320BothThemesAndForcedColors: true,
  });
  enterPhase("prepare-project-rename-fixtures");
  const projects = await createProjectRenameFixture(page);
  await application.close();
  application = undefined;
  confirmProjectRenameFixture(databaseFile, projects);
  page = await start();
  await open(page);
  enterPhase("verify-packaged-thesis-profile", ".project-selector-button");
  const research = await verifyPackagedThesisProfile(application, page, projects);
  record("packaged-thesis-profile", research.profile);
  record("packaged-research-stage", research.stage);
  record("packaged-manuscript-revisions", research.manuscripts);
  record("packaged-private-notes", research.notes);
  enterPhase("verify-packaged-project-rename", ".project-selector-button");
  record(
    "packaged-project-rename",
    await verifyPackagedProjectRename(application, page, projects, restoredLocale),
  );
  await application.close();
  application = undefined;
  verifyStableSentinels(launch.profile);
  record("bounded-clean-shutdown", { stableSentinelsUnchanged: true });
  expect(receipt.cases.map((row) => row.id).sort()).toEqual(
    [
      ...inventory.graphical_cases,
      ...inventory.interruption_points.map((point) => `process-interruption-${point}`),
    ].sort(),
  );
} catch (error) {
  console.error(`Storage acceptance failed: ${String(error).slice(0, 8192)}`);
  process.exitCode = 1;
  await reportFailure(error);
} finally {
  if (application)
    await application.close().catch((error) => {
      receipt.cases.push({ id: "cleanup", result: "fail", error: String(error) });
      console.error(`Storage acceptance cleanup failed: ${String(error).slice(0, 8192)}`);
      process.exitCode = 1;
    });
  fs.writeFileSync(
    path.join(output, "storage-receipt.json"),
    JSON.stringify(receipt, null, 2) + "\n",
  );
}
