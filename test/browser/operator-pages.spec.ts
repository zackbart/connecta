import { expect, test, type Page } from "@playwright/test";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { accessTokens } from "../../src/access-tokens.js";
import { activityHistory, type ToolCallActivityEvent } from "../../src/activity.js";
import { CONFIG_DEFAULTS } from "../../src/config-defaults.js";
import { encryptedCredentialVault } from "../../src/credentials.js";
import { memoryStorage } from "../../src/storage/memory.js";
import type { Connector } from "../../src/types.js";
import { fakeClerkAuth } from "../fixtures/http.js";
import { createTestConnecta } from "../helpers.js";

const TOKEN = "pages-operator";
const CLERK = "https://clerk.example.test";
const CATALOG_TEXT = '<img src=x onerror="window.__catalogExecuted=true">';
const RAW_ERROR = "downstream-error-secret";
let server: Server;
let origin: string;
let app: ReturnType<typeof createTestConnecta>;

const catalog = [
  {
    name: "read",
    description: "Read repository metadata",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: { owner: { type: "string" } } },
    outputSchema: { type: "array", items: { type: "string" } },
  },
  { name: "write", description: CATALOG_TEXT, inputSchema: { type: "object" } },
];
const event = (id: string, requestId: string, toolName: string): ToolCallActivityEvent => ({
  schemaVersion: 1,
  id,
  requestId,
  occurredAt: "2026-10-08T12:00:00.000Z",
  actor: { kind: "clerk", id: "pages-user", namespace: CLERK },
  connectorId: "github",
  toolName,
  address: `github.${toolName}`,
  source: "call_tool",
  outcome: "success",
  durationMs: 8,
  attempts: 1,
  serverName: "Production",
  serverVersion: "1",
  classification: toolName === "read" ? "read" : "write",
  resultBytes: 42,
  packageVersion: "0.28.1",
  clientName: "Claude Code",
  clientVersion: "2.1.0",
});

test.beforeAll(async () => {
  server = createServer(async (incoming, outgoing) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const url = new URL(incoming.url ?? "/", origin);
    if (url.pathname === "/consent") {
      outgoing.writeHead(200, { "Content-Type": "text/html" });
      outgoing.end("<!doctype html><title>Consent</title>");
      return;
    }
    const response = await app.fetch(
      new Request(url, {
        method: incoming.method ?? "GET",
        headers: incoming.headers as HeadersInit,
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      }),
    );
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const storage = memoryStorage();
  const github: Connector = {
    id: "github",
    title: "GitHub",
    description: "Repositories and issues",
    staticTools: catalog,
    listTools: async () => catalog,
    callTool: async () => null,
    status: async () => ({ state: "ok" }),
  };
  const slack: Connector = {
    id: "slack",
    title: "Slack",
    authScope: "personal",
    description: "Messages and channels",
    listTools: async () => [],
    callTool: async () => null,
    status: async () => ({ state: "auth_required", message: RAW_ERROR }),
    startAuth: async () => {
      return { state: "auth_required", authorizationUrl: `${origin}/consent?state=pages-flow` };
    },
    finishAuth: async () => {},
    verifyState: async () => true,
    disconnectAuth: async () => {},
  };
  app = createTestConnecta({
    connectors: [github, slack, { ...github, id: "slot", title: "Empty slot", credential: { label: "API key" } }],
    auth: fakeClerkAuth({ token: TOKEN, userId: "pages-user" }),
    publicUrl: origin,
    storage,
    vault: encryptedCredentialVault(storage, "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc="),
    logger: "silent",
    serverInfo: { name: "Production", version: "1" },
    calls: { maxResultBytes: CONFIG_DEFAULTS.calls.maxResultBytes },
    // pages-user is the default maintainer, and so sees every connector and
    // pool (#837); pages-member is support's one member.
    pools: {
      support: {
        surface: "native",
        executeCode: false,
        tools: ["github.read"],
        readOnly: true,
        members: ["pages-member"],
      },
    },
    accessTokens: accessTokens(storage),
    activity: activityHistory({
      store: {
        record: () => {},
        list: async () => ({
          events: [
            event("a", "request-one", "read"),
            event("b", "request-one", "write"),
            event("c", "request-two", "read"),
          ],
        }),
      },
    }),
  });
});
test.afterAll(async () => {
  await app.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function session(page: Page) {
  await page.context().addCookies([{ name: "__session", value: TOKEN, url: origin }]);
  await page.route(`${CLERK}/**`, (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `window.Clerk={user:{},session:{id:'fixture',getToken:async()=>${JSON.stringify(TOKEN)}},load:async()=>{},addListener:()=>{},signOut:async()=>{},redirectToSignIn:()=>{}};`,
    }),
  );
  await page.addInitScript(
    "window.__csp = []; document.addEventListener('securitypolicyviolation', event => window.__csp.push(event.effectiveDirective));",
  );
}
async function clean(page: Page) {
  expect(await page.evaluate("window.__csp")).toEqual([]);
  await expect(page.locator("body")).not.toContainText(RAW_ERROR);
}

test("tool filters use resolved classification and schema catalog text stays inert", async ({ page }) => {
  await session(page);
  await page.goto(origin + "/connectors/github#tools");
  await page.getByLabel("Filter tools", { exact: true }).fill("github.");
  const classification = page.getByRole("group", { name: "Tool classification" });
  await classification.getByRole("button", { name: /^Read/ }).click();
  await expect(classification.getByRole("button", { name: /^Read/ })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "github.read", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "github.write", exact: true })).toHaveCount(0);
  await classification.getByRole("button", { name: /^Write/ }).click();
  const writeRow = page
    .getByRole("listitem")
    .filter({ has: page.getByRole("button", { name: "github.write", exact: true }) });
  await expect(writeRow.getByText("Write", { exact: true })).toBeVisible();
  await expect(writeRow.getByText("Asks first", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "github.write", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "github.write", exact: true });
  await expect(dialog.getByText("Write", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Asks first", { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("heading", { name: "Input schema" })).toBeVisible();
  await expect(dialog.locator("p").filter({ hasText: CATALOG_TEXT })).toBeVisible();
  await expect(page.locator('img[src="x"]')).toHaveCount(0);
  expect(await page.evaluate("window.__catalogExecuted")).toBeUndefined();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "github.write", exact: true })).toBeFocused();
  await clean(page);
});

test("a tool's schema drawer keeps focus inside and hands it back to its tool however it closes", async ({ page }) => {
  await session(page);
  await page.goto(origin + "/connectors/github#tools");
  const tool = page.getByRole("button", { name: "github.write", exact: true });
  const drawer = page.locator(".dialog-content");
  const inside = () => drawer.evaluate((node) => node.contains(node.ownerDocument.activeElement));
  const closings: Array<[string, () => Promise<void>]> = [
    ["Escape", () => page.keyboard.press("Escape")],
    ["Close", () => drawer.getByRole("button", { name: "Close dialog", exact: true }).click()],
    ["outside press", () => page.mouse.click(8, 400)],
  ];
  for (const [how, close] of closings) {
    await tool.click();
    await expect(drawer, how).toBeVisible();
    await expect(drawer.locator(".dialog-title"), how).toHaveText("github.write");
    await expect.poll(inside, { message: how }).toBe(true);
    for (let press = 0; press < 6; press++) {
      await page.keyboard.press(press % 2 ? "Shift+Tab" : "Tab");
      expect(await inside(), `${how}: Tab ${press}`).toBe(true);
    }
    await close();
    await expect(drawer, how).toHaveCount(0);
    await expect(tool, how).toBeFocused();
  }
  await clean(page);
});

test("Activity keeps filters in history, groups requests, and leaves old rows ungrouped", async ({ page }) => {
  await session(page);
  await page.goto(origin + "/activity?connector=github&q=read");
  await expect(page.getByLabel("Search loaded activity")).toHaveValue("read");
  await expect(page.locator(".request-group")).toHaveCount(2);
  await page.getByLabel("Search loaded activity").fill("");
  await expect(page.locator('[aria-label="Request request-one"] .activity-item')).toHaveCount(2);
  const row = page.locator('[aria-label="Request request-one"] .activity-item').first();
  // The row shows size compactly; opening it shows everything recorded.
  await expect(row.getByText("42 B", { exact: true })).toBeVisible();
  await expect(row.locator(".activity-detail")).toBeHidden();
  await row.locator("summary").click();
  const detail = row.locator(".activity-detail");
  await expect(detail.getByText("read", { exact: true })).toBeVisible();
  await expect(detail.getByText("42 bytes", { exact: true })).toBeVisible();
  await expect(detail.getByText("0.28.1", { exact: true })).toBeVisible();
  await expect(detail.getByText("Claude Code 2.1.0", { exact: true })).toBeVisible();
  await expect(row.locator("input, select, textarea, button")).toHaveCount(0);
  // No native selects: outcome is a segmented control, connector and source are chips.
  await expect(page.locator("#activityView select")).toHaveCount(0);
  const outcome = page.getByRole("group", { name: "Outcome", exact: true });
  await outcome.getByRole("button", { name: "Failed", exact: true }).click();
  await expect(page).toHaveURL(/outcome=failed/);
  await expect(page.getByText("No matches", { exact: true })).toBeVisible();
  await page.goBack();
  await expect(outcome.getByRole("button", { name: "All", exact: true })).toHaveAttribute("aria-pressed", "true");
  const connector = page.getByRole("group", { name: "Connector", exact: true });
  await expect(connector.getByRole("button", { name: /github/i })).toHaveAttribute("aria-pressed", "true");
  await connector.getByRole("button", { name: /github/i }).click();
  await expect(page).not.toHaveURL(/connector=/);
  await page.route("**/ui/api/activity*", (route) => {
    const old = event("old", "", "read");
    delete (old as Partial<ToolCallActivityEvent>).requestId;
    delete old.classification;
    delete old.resultBytes;
    delete old.packageVersion;
    delete old.clientName;
    delete old.clientVersion;
    return route.fulfill({ json: { events: [old, { ...old, id: "older" }] } });
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.locator('[aria-label="Ungrouped call"]')).toHaveCount(2);
  for (const group of await page.locator('[aria-label="Ungrouped call"]').all()) {
    await expect(group.locator(".activity-item")).toHaveCount(1);
    await expect(group.locator(".activity-size")).toHaveText("");
    for (const label of ["Kind", "Size", "Request", "Client", "Connecta"])
      await expect(group.locator("dt").getByText(label, { exact: true })).toHaveCount(0);
  }
  await clean(page);
});

test("page headings take focus across every page, and Activity's Retry returns to its heading", async ({ page }) => {
  await session(page);
  await page.goto(origin + "/connectors");
  for (const [link, heading] of [
    ["Activity", "#activityHeading"],
    ["Settings", "#settingsHeading"],
    ["Overview", "#overviewHeading"],
    ["Activity", "#activityHeading"],
    ["Connectors", "#connectionsHeading"],
    ["Settings", "#settingsHeading"],
  ] as const) {
    await page.getByRole("link", { name: link, exact: true }).click();
    await expect(page.locator(heading)).toBeFocused();
  }
  await page.route("**/ui/api/activity*", (route) => route.fulfill({ status: 500, json: { error: "unavailable" } }));
  await page.goto(origin + "/activity");
  await expect(page.locator("#activityError")).toContainText("Activity couldn't be loaded");
  await page.unroute("**/ui/api/activity*");
  await page.locator("#activityError").getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.locator("#activityHeading")).toBeFocused();
  await expect(page.locator(".activity-item")).toHaveCount(3);
  await clean(page);
});

test("an activity read keeps going when the page is left, and lands when the operator returns", async ({ page }) => {
  await session(page);
  await page.goto(origin + "/activity");
  await expect(page.locator(".activity-item")).toHaveCount(3);
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let held = 0;
  await page.route("**/ui/api/activity*", async (route) => {
    held++;
    await released;
    await route.continue();
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect.poll(() => held).toBe(1);
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await expect(page.locator("#settingsHeading")).toBeFocused();
  await page.getByRole("link", { name: "Activity", exact: true }).click();
  await expect(page.locator("#activityHeading")).toBeFocused();
  release();
  await expect(page.locator(".activity-item")).toHaveCount(3);
  await expect(page.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
  expect(held).toBe(1);
  await clean(page);
});

test("a connector's Activity tab shows only its calls, and its read lands after the tab is left", async ({ page }) => {
  await session(page);
  await page.goto(origin + "/connectors/slack#activity");
  await expect(page.locator("#activityView")).toContainText("No calls yet");
  await page.goto(origin + "/connectors/github#activity");
  await expect(page.locator(".activity-item")).toHaveCount(3);
  await expect(page.locator("#activityView").getByRole("group", { name: "Connector" })).toHaveCount(0);
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/ui/api/activity*", async (route) => {
    await released;
    await route.continue();
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("tab", { name: "Tools", exact: true }).click();
  await expect(page.locator("#activityView")).toHaveCount(0);
  await page.getByRole("tab", { name: "Activity", exact: true }).click();
  release();
  await expect(page.locator(".activity-item")).toHaveCount(3);
  await expect(page.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
  await clean(page);
});

const searchQuery = (page: Page) => new URL(page.url()).searchParams.get("q");
const activitySearch = (page: Page) => page.getByLabel("Search loaded activity");
const editInOneTask = (page: Page, steps: ReadonlyArray<readonly ["insertText" | "delete", string?]>) =>
  page.evaluate(
    `(() => {
      const input = document.getElementById("activitySearch");
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      for (const [command, text] of ${JSON.stringify(steps)}) document.execCommand(command, false, text);
    })()`,
  );
const imeSession = async (page: Page) => {
  const ime = await page.context().newCDPSession(page);
  return {
    compose: (text: string) =>
      ime.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length }),
    commit: (text: string) => ime.send("Input.insertText", { text }),
    cancel: () => ime.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 }),
    detach: () => ime.detach(),
  };
};

const walkBack = async (page: Page, typed: string) => {
  for (let length = typed.length - 1; length >= 0; length--) {
    await page.goBack();
    await expect(activitySearch(page)).toHaveValue(typed.slice(0, length));
    await expect.poll(() => searchQuery(page)).toBe(length ? typed.slice(0, length) : null);
  }
};
const expectSearch = async (page: Page, value: string) => {
  await expect(activitySearch(page)).toHaveValue(value);
  await expect.poll(() => searchQuery(page)).toBe(value || null);
};

for (const path of ["/activity", "/connectors/github#activity"]) {
  test(`Activity search at ${path} keeps every keystroke of a burst, one history entry each`, async ({ page }) => {
    await session(page);
    await page.goto(origin + path);
    await expect(page.locator(".activity-item")).toHaveCount(3);
    const search = activitySearch(page);
    const typed = "github.write";
    await search.pressSequentially(typed, { delay: 0 });
    await expect(search).toHaveValue(typed);
    await expect.poll(() => searchQuery(page)).toBe(typed);
    await walkBack(page, typed);
    await page.goForward();
    await expect(search).toHaveValue("g");
    await expect.poll(() => searchQuery(page)).toBe("g");
    await clean(page);
  });
}

test("Activity search follows navigation after a burst that repeats or returns to a query", async ({ page }) => {
  await session(page);
  const search = activitySearch(page);
  const activityLink = page.getByRole("link", { name: "Activity", exact: true });
  await page.goto(origin + "/activity");
  await expect(page.locator(".activity-item")).toHaveCount(3);
  await editInOneTask(page, [["insertText", "a"], ["delete"], ["insertText", "a"]]);
  await expect(search).toHaveValue("a");
  await expect.poll(() => searchQuery(page)).toBe("a");
  await activityLink.click();
  await expect.poll(() => searchQuery(page)).toBeNull();
  await expect(search).toHaveValue("");
  await search.blur();
  await expect(search).toHaveValue("");
  await page.goto(origin + "/activity?q=read");
  await expect(search).toHaveValue("read");
  await editInOneTask(page, [["insertText", "x"], ["delete"]]);
  await expect(search).toHaveValue("read");
  await expect.poll(() => searchQuery(page)).toBe("read");
  await activityLink.click();
  await expect.poll(() => searchQuery(page)).toBeNull();
  await expect(search).toHaveValue("");
  await clean(page);
});

test("Activity search pushes composed text once committed, and Clear filters resets it", async ({ page }) => {
  await session(page);
  const search = activitySearch(page);
  await page.goto(origin + "/activity");
  await expect(page.locator(".activity-item")).toHaveCount(3);
  await search.focus();
  const ime = await imeSession(page);
  const entries = await page.evaluate<number>("history.length");
  await ime.compose("に");
  await ime.compose("にほ");
  await expect(search).toHaveValue("にほ");
  expect(searchQuery(page)).toBeNull();
  await ime.cancel();
  await expect(search).toHaveValue("");
  expect(searchQuery(page)).toBeNull();
  expect(await page.evaluate<number>("history.length")).toBe(entries);
  await ime.compose("にほ");
  await ime.commit("日本");
  await expect(search).toHaveValue("日本");
  await expect.poll(() => searchQuery(page)).toBe("日本");
  expect(await page.evaluate<number>("history.length")).toBe(entries + 1);
  await ime.detach();
  await expect(page.getByText("No matches", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await expect(search).toHaveValue("");
  await expect.poll(() => searchQuery(page)).toBeNull();
  await clean(page);
});

for (const ending of ["cancelled", "committed"] as const) {
  test(`Back during an Activity search composition wins when the composition is ${ending}`, async ({ page }) => {
    await session(page);
    const search = activitySearch(page);
    await page.goto(origin + "/activity");
    await expect(page.locator(".activity-item")).toHaveCount(3);
    await search.pressSequentially("ab");
    await expect.poll(() => searchQuery(page)).toBe("ab");
    const ime = await imeSession(page);
    await ime.compose("にほ");
    await expect(search).toHaveValue("abにほ");
    await page.goBack();
    await expect.poll(() => searchQuery(page)).toBe("a");
    if (ending === "cancelled") await ime.cancel();
    else await ime.commit("日本");
    await expect(search).toHaveValue("a");
    await expect.poll(() => searchQuery(page)).toBe("a");
    await ime.detach();
    await page.goForward();
    await expect(search).toHaveValue("ab");
    await expect.poll(() => searchQuery(page)).toBe("ab");
    await clean(page);
  });
}

for (const path of ["/activity", "/connectors/github#activity"]) {
  test(`Activity search at ${path} keeps a one-task burst, one history entry each`, async ({ page }) => {
    await session(page);
    await page.goto(origin + path);
    await expect(page.locator(".activity-item")).toHaveCount(3);
    const typed = "github.wr";
    await editInOneTask(
      page,
      [...typed].map((character) => ["insertText", character] as const),
    );
    await expectSearch(page, typed);
    await walkBack(page, typed);
    await clean(page);
  });

  test(`Activity search at ${path} drops a composition that two Backs return to an equal query`, async ({ page }) => {
    await session(page);
    await page.goto(origin + path);
    await expect(page.locator(".activity-item")).toHaveCount(3);
    const search = activitySearch(page);
    await search.pressSequentially("abc");
    await search.press("Backspace");
    await expectSearch(page, "ab");
    const ime = await imeSession(page);
    await ime.compose("にほ");
    await expect(search).toHaveValue("abにほ");
    await page.goBack();
    await expect.poll(() => searchQuery(page)).toBe("abc");
    await page.goBack();
    await expect.poll(() => searchQuery(page)).toBe("ab");
    await ime.commit("日本");
    await expectSearch(page, "ab");
    await ime.detach();
    await page.goForward();
    await expectSearch(page, "abc");
    await page.goForward();
    await expectSearch(page, "ab");
    await clean(page);
  });

  test(`Activity search at ${path} drops a composition that Escape cancels after Back`, async ({ page }) => {
    await session(page);
    await page.goto(origin + path);
    await expect(page.locator(".activity-item")).toHaveCount(3);
    const search = activitySearch(page);
    await search.pressSequentially("ab");
    await expectSearch(page, "ab");
    const ime = await imeSession(page);
    await ime.compose("にほ");
    await expect(search).toHaveValue("abにほ");
    await page.goBack();
    await expect.poll(() => searchQuery(page)).toBe("a");
    await page.keyboard.press("Escape");
    await expectSearch(page, "a");
    await ime.detach();
    await page.goForward();
    await expectSearch(page, "ab");
    await clean(page);
  });
}

test("Activity search edits push normally after a superseded composition, and Escape clears as before", async ({
  page,
}) => {
  await session(page);
  await page.goto(origin + "/activity");
  await expect(page.locator(".activity-item")).toHaveCount(3);
  const search = activitySearch(page);
  await search.pressSequentially("ab");
  const ime = await imeSession(page);
  await ime.compose("にほ");
  await page.goBack();
  await expect.poll(() => searchQuery(page)).toBe("a");
  await ime.commit("日本");
  await expectSearch(page, "a");
  await search.press("z");
  await expectSearch(page, "az");
  await ime.compose("にほ");
  await ime.commit("日本");
  await expectSearch(page, "az日本");
  await ime.detach();
  await page.keyboard.press("Escape");
  await expectSearch(page, "");
  await page.goBack();
  await expectSearch(page, "az日本");
  await page.goBack();
  await expectSearch(page, "az");
  await page.goBack();
  await expectSearch(page, "a");
  await page.goBack();
  await expectSearch(page, "");
  await clean(page);
});

type ImeEvent =
  | readonly ["compositionstart"]
  | readonly ["compositionend", string]
  | readonly ["input", string, boolean, string];
const dispatchIme = (page: Page, events: ReadonlyArray<ImeEvent>) =>
  page.evaluate(
    `(() => {
      const input = document.getElementById("activitySearch");
      input.focus();
      for (const [type, value, isComposing, inputType] of ${JSON.stringify(events)}) {
        if (value !== undefined) input.value = value;
        const event =
          type === "input"
            ? new InputEvent("input", { bubbles: true, isComposing })
            : new CompositionEvent(type, { bubbles: true });
        if (type === "input") Object.defineProperty(event, "inputType", { value: inputType });
        input.dispatchEvent(event);
      }
    })()`,
  );
const imeOrders: Record<string, (before: string, after: string) => ReadonlyArray<ImeEvent>> = {
  Chromium: (before, after) => [
    ["input", after, true, "insertCompositionText"],
    ["compositionend", after],
  ],
  "Firefox 136 and later": (before, after) => [
    ["input", after, true, "insertCompositionText"],
    ["compositionend", after],
    ["input", after, false, "insertCompositionText"],
  ],
  "Firefox before 136": (before, after) => [
    ["compositionend", after],
    ["input", after, false, "insertCompositionText"],
  ],
  "Firefox with Input Events Level 2": (before, after) => [
    ["input", after, true, "insertCompositionText"],
    ["compositionend", after],
    ["input", after, false, after === before ? "deleteCompositionText" : "insertFromComposition"],
  ],
  Safari: (before, after) => [
    ["input", before, true, "deleteCompositionText"],
    ...(after === before ? [] : [["input", after, true, "insertFromComposition"] as const]),
    ["compositionend", after],
  ],
};
const startIme = (page: Page, before: string) =>
  dispatchIme(page, [["compositionstart"], ["input", before + "にほ", true, "insertCompositionText"]]);

for (const [browser, ending] of Object.entries(imeOrders)) {
  test(`Activity search adds one history entry per committed composition in ${browser}'s event order`, async ({
    page,
  }) => {
    await session(page);
    await page.goto(origin + "/activity");
    await expect(page.locator(".activity-item")).toHaveCount(3);
    const search = activitySearch(page);
    await search.pressSequentially("ab");
    await expectSearch(page, "ab");
    const entries = await page.evaluate<number>("history.length");
    await startIme(page, "ab");
    await dispatchIme(page, ending("ab", "ab"));
    await expectSearch(page, "ab");
    expect(await page.evaluate<number>("history.length")).toBe(entries);
    await startIme(page, "ab");
    await dispatchIme(page, ending("ab", "ab日本"));
    await expectSearch(page, "ab日本");
    expect(await page.evaluate<number>("history.length")).toBe(entries + 1);
    await search.press("z");
    await expectSearch(page, "ab日本z");
    expect(await page.evaluate<number>("history.length")).toBe(entries + 2);
    await page.goBack();
    await expectSearch(page, "ab日本");
    await page.goBack();
    await expectSearch(page, "ab");
    await clean(page);
  });

  test(`Activity search drops a composition superseded by Back in ${browser}'s event order`, async ({ page }) => {
    await session(page);
    await page.goto(origin + "/activity");
    await expect(page.locator(".activity-item")).toHaveCount(3);
    const search = activitySearch(page);
    await search.pressSequentially("ab");
    await expectSearch(page, "ab");
    const entries = await page.evaluate<number>("history.length");
    await startIme(page, "ab");
    await expect(search).toHaveValue("abにほ");
    await page.goBack();
    await expect.poll(() => searchQuery(page)).toBe("a");
    await dispatchIme(page, ending("ab", "ab日本"));
    await expectSearch(page, "a");
    expect(await page.evaluate<number>("history.length")).toBe(entries);
    await page.goForward();
    await expectSearch(page, "ab");
    await dispatchIme(page, [["input", "ab日本", false, "insertFromPaste"]]);
    await expectSearch(page, "ab日本");
    await page.goBack();
    await expectSearch(page, "ab");
    await clean(page);
  });

  test(`Activity search drops a cancelled composition over a selection superseded by Back in ${browser}'s event order`, async ({
    page,
  }) => {
    await session(page);
    await page.goto(origin + "/activity");
    await expect(page.locator(".activity-item")).toHaveCount(3);
    const search = activitySearch(page);
    await search.pressSequentially("abc");
    await expectSearch(page, "abc");
    const entries = await page.evaluate<number>("history.length");
    await dispatchIme(page, [["compositionstart"], ["input", "aにほc", true, "insertCompositionText"]]);
    await expect(search).toHaveValue("aにほc");
    await page.goBack();
    await expect.poll(() => searchQuery(page)).toBe("ab");
    await dispatchIme(page, ending("ac", "ac"));
    await expectSearch(page, "ab");
    expect(await page.evaluate<number>("history.length")).toBe(entries);
    await page.goForward();
    await expectSearch(page, "abc");
    await clean(page);
  });

  test(`Activity search keeps a deletion and a composition committed in one task in ${browser}'s event order`, async ({
    page,
  }) => {
    await session(page);
    await page.goto(origin + "/activity");
    await expect(page.locator(".activity-item")).toHaveCount(3);
    const search = activitySearch(page);
    await search.pressSequentially("abc");
    await expectSearch(page, "abc");
    await dispatchIme(page, [
      ["input", "ab", false, "deleteContentBackward"],
      ["compositionstart"],
      ["input", "abc", true, "insertCompositionText"],
      ...ending("ab", "abc"),
    ]);
    await expectSearch(page, "abc");
    await page.goBack();
    await expectSearch(page, "ab");
    await clean(page);
  });
}

test("Activity search pushes what the field holds when a composition over a selection is cancelled", async ({
  page,
}) => {
  await session(page);
  await page.goto(origin + "/activity?q=abc");
  await expect(page.locator(".activity-item")).toHaveCount(0);
  const search = activitySearch(page);
  await expect(search).toHaveValue("abc");
  await page.evaluate(`(() => {
    const input = document.getElementById("activitySearch");
    input.focus();
    input.setSelectionRange(1, 2);
  })()`);
  const entries = await page.evaluate<number>("history.length");
  const ime = await imeSession(page);
  await ime.compose("にほ");
  await expect(search).toHaveValue("aにほc");
  expect(searchQuery(page)).toBe("abc");
  await ime.cancel();
  await expectSearch(page, "ac");
  expect(await page.evaluate<number>("history.length")).toBe(entries + 1);
  await ime.detach();
  await page.goBack();
  await expectSearch(page, "abc");
  await clean(page);
});

test("Activity search keeps Forward when a composition commits the query a differently spelled URL holds", async ({
  page,
}) => {
  await session(page);
  await page.goto(origin + "/activity?q=%61bc");
  const search = activitySearch(page);
  await expect(search).toHaveValue("abc");
  await search.press("End");
  await search.press("d");
  await expectSearch(page, "abcd");
  await page.goBack();
  await expectSearch(page, "abc");
  const entries = await page.evaluate<number>("history.length");
  await page.evaluate(`(() => {
    const input = document.getElementById("activitySearch");
    input.focus();
    input.setSelectionRange(1, 2);
  })()`);
  const ime = await imeSession(page);
  await ime.compose("b");
  await ime.commit("b");
  await ime.detach();
  await expectSearch(page, "abc");
  expect(new URL(page.url()).search).toBe("?q=%61bc");
  expect(await page.evaluate<number>("history.length")).toBe(entries);
  await page.goForward();
  await expectSearch(page, "abcd");
  await clean(page);
});

test("Activity search keeps an empty query parameter when a composition is cancelled at the caret", async ({
  page,
}) => {
  await session(page);
  await page.goto(origin + "/activity?q=");
  await expect(page.locator(".activity-item")).toHaveCount(3);
  const search = activitySearch(page);
  await search.focus();
  const entries = await page.evaluate<number>("history.length");
  const ime = await imeSession(page);
  await ime.compose("にほ");
  await expect(search).toHaveValue("にほ");
  await ime.cancel();
  await ime.detach();
  await expect(search).toHaveValue("");
  await search.press("z");
  await expectSearch(page, "z");
  expect(await page.evaluate<number>("history.length")).toBe(entries + 1);
  await page.goBack();
  await expect(search).toHaveValue("");
  await expect.poll(() => new URL(page.url()).search).toBe("?q=");
  await clean(page);
});

test("legacy pages and connector tabs replace their URL and preserve handoff queries", async ({ page }) => {
  await session(page);
  for (const [oldPath, path, heading] of [
    ["/access", "/endpoints", "Endpoints"],
    ["/tools", "/connectors", "Connectors"],
    ["/config", "/settings", "Settings"],
  ]) {
    await page.goto(origin + oldPath + "?keep=1");
    await expect(page).toHaveURL(origin + path + "?keep=1");
    await expect(page.getByRole("heading", { name: heading!, exact: true })).toBeVisible();
    if (path === "/endpoints") await expect(page.getByText("native · code off", { exact: true })).toBeVisible();
  }
  for (const hash of ["config", "auth", "diagnostics"]) {
    await page.goto(origin + `/connectors/github?h=signed#${hash}`);
    await expect(page).toHaveURL(origin + "/connectors/github?h=signed#connection");
    await expect(page.getByRole("tab", { name: "Connection", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tab")).toHaveCount(3);
  }
  await clean(page);
});
