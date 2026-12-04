import { expect, test, type Page } from "@playwright/test";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { cloudflareAccessAuth } from "../../src/auth/cloudflare-access.js";
import { memoryStorage } from "../../src/storage/memory.js";
import { renderUiHtml, type UiData } from "../../src/ui.js";
import { fakeClerkAuth } from "../fixtures/http.js";
import { createTestConnecta } from "../helpers.js";
import { machineAuth } from "../helpers/machine-auth.js";
import { fixtureContract } from "./operator-fixture.js";

const TOKEN = "shell-fixture-token";
const CLERK = "https://clerk.example.com";
const CLERK_KEY = `pk_live_${Buffer.from("clerk.example.com$").toString("base64")}`;
let server: Server;
let origin: string;
const fixture: UiData = {
  viewerKey: "opaque-viewer",
  serverInfo: { name: "Production", version: "1.0" },
  connectaVersion: "0.29",
  activityEnabled: true,
  credentialManagement: "no_slots",
  oauthManagement: false,
  connectors: [
    {
      id: "github",
      title: "GitHub",
      description: "Repositories, issues and pull requests",
      authScope: "shared",
      status: "ok",
      toolCount: 18,
      tools: [],
    },
    {
      id: "linear",
      title: "Linear",
      description: "Issues, projects and team workflows",
      authScope: "shared",
      status: "ok",
      toolCount: 12,
      tools: [],
    },
    {
      id: "slack",
      title: "Slack",
      description: "Messages and channels",
      authScope: "personal",
      status: "auth_required",
      problem: "oauth_required",
      toolCount: 0,
      tools: [],
    },
  ],
};

test.beforeAll(async () => {
  const apps = [false, true].map((clerk) =>
    createTestConnecta({
      connectors: [],
      auth: clerk ? fakeClerkAuth({ frontendApiUrl: CLERK }) : machineAuth(TOKEN),
      storage: memoryStorage(),
    }),
  );
  const accessApp = createTestConnecta({
    connectors: [],
    auth: cloudflareAccessAuth(),
    // cloudflareAccessAuth() registers no test maintainer; the Access identity below is one (#837).
    maintainers: [{ namespace: "cloudflare-access", id: "access-operator" }],
    storage: memoryStorage(),
  });
  server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", origin);
    const clerk = url.searchParams.has("clerk");
    const access =
      request.headers["x-test-access"] === "1" ||
      url.searchParams.has("access") ||
      new URL(request.headers.referer ?? origin).searchParams.has("access");
    const result = await (access ? accessApp : apps[clerk ? 1 : 0]!).fetch(
      new Request(url, { method: request.method ?? "GET", headers: request.headers as Record<string, string> }),
      undefined,
      access
        ? { waitUntil() {}, access: { aud: "app", getIdentity: async () => ({ user_uuid: "access-operator" }) } }
        : undefined,
    );
    response.writeHead(result.status, Object.fromEntries(result.headers));
    // Stable fixture URL makes visual snapshots independent of the ephemeral port.
    if (url.pathname === "/")
      response.end(
        renderUiHtml(
          access
            ? { kind: "cloudflare-access" }
            : clerk
              ? { kind: "clerk", publishableKey: CLERK_KEY, frontendApiUrl: CLERK }
              : undefined,
          "https://connecta.example/mcp",
        ),
      );
    else response.end(Buffer.from(await result.arrayBuffer()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
test.afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function openShell(page: Page, scheme = "light", clerk = false, crowded = false) {
  const served = crowded
    ? {
        ...fixture,
        serverInfo: { name: "Assistant tools production deployment", version: "1.0" },
        accessTokenManagement: "available" as const,
      }
    : fixture;
  await page.route("**/ui/api/config*", async (route) => route.fulfill({ json: await fixtureContract(served) }));
  await page.route("**/ui/data", (route) =>
    route.fulfill({
      json: { ...served, connectors: served.connectors.map((c) => ({ ...c, status: "loading", toolCount: 0 })) },
    }),
  );
  await page.route("**/ui/connectors/*", (route) =>
    route.fulfill({
      json: {
        ...fixture.connectors.find((c) => route.request().url().split("/").pop() === c.id),
        viewerKey: "opaque-viewer",
      },
    }),
  );
  await page.addInitScript(
    `localStorage.setItem('connecta:token', ${JSON.stringify(TOKEN)}); localStorage.setItem('connecta:scheme', ${JSON.stringify(scheme)});`,
  );
  if (crowded)
    await page.route("**/endpoints", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: renderUiHtml(undefined, "https://connecta.example/mcp", {
          ownerName: "Example",
          productName: "Connecta",
        }),
      }),
    );
  await page.goto(origin + (clerk ? "/endpoints?clerk" : "/endpoints"));
  await expect(page.getByRole("heading", { name: "Endpoints", exact: true })).toBeVisible();
  await expect(page.locator(".endpoint-table")).toBeVisible();
  await page.evaluate("document.fonts.ready");
}

test("configured Clerk loader and its child script work under self CSP; inline and foreign scripts are blocked", async ({
  page,
}) => {
  await page.route(`${CLERK}/**`, (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `
    window.Clerk = { session: { id:'fixture', getToken: async () => 'clerk-operator' }, load: async () => {}, addListener: () => {} };
    const child = document.createElement('script'); child.src='/ui/assets/clerk-child.js'; document.head.append(child);
  `,
    }),
  );
  await page.route("**/ui/assets/clerk-child.js", (route) =>
    route.fulfill({ contentType: "text/javascript", body: "window.__clerkChild = true" }),
  );
  await openShell(page, "light", true);
  await expect.poll(() => page.evaluate("window.__clerkChild")).toBe(true);
  const response = await page.request.get(origin + "/?clerk");
  expect(response.headers()["content-security-policy"]).toContain(
    `script-src 'self' ${CLERK} https://challenges.cloudflare.com;`,
  );
  const violations = await page.evaluate(`new Promise(resolve => {
    const blocked = []; document.addEventListener('securitypolicyviolation', event => {
      blocked.push(event.blockedURI); if (blocked.length === 2) resolve(blocked);
    });
    const inline = document.createElement('script'); inline.textContent = 'window.__inlineRan = true'; document.head.append(inline);
    const foreign = document.createElement('script'); foreign.src='https://foreign.invalid/script.js'; document.head.append(foreign);
  })`);
  expect(violations).toEqual(expect.arrayContaining(["inline", "https://foreign.invalid/script.js"]));
  expect(await page.evaluate("window.__inlineRan")).toBeUndefined();
});

test("command palette filters, traps focus and restores its trigger", async ({ page }) => {
  await openShell(page);
  const trigger = page.getByRole("button", { name: "Search" });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Search" });
  await expect(dialog).toBeVisible();
  const input = page.getByPlaceholder("Search pages, connectors, tools…");
  await expect(input).toBeFocused();
  await input.fill("Act");
  await expect(page.getByRole("option", { name: "Activity" })).toBeVisible();
  await expect(page.getByRole("option", { name: "Connectors" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await page.keyboard.press("ControlOrMeta+k");
  await expect(dialog).toBeVisible();
  await expect(input).toHaveValue("");
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByRole("button", { name: "Close dialog" })).toBeFocused();
  await page.keyboard.press("ControlOrMeta+k");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("command palette finds connectors by id and moves through results with the arrow keys", async ({ page }) => {
  await openShell(page);
  await page.keyboard.press("ControlOrMeta+k");
  const input = page.getByPlaceholder("Search pages, connectors, tools…");
  await input.fill("linear");
  await expect(page.getByRole("option", { name: "Linear" })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(origin + "/connectors/linear#tools");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+k");
  await expect(input).toHaveValue("");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(origin + "/endpoints");
  await expect(page.getByRole("heading", { name: "Endpoints", exact: true })).toBeFocused();
});

for (const fromAppearance of [false, true]) {
  test(`palette page selection leaves focus at the destination heading${fromAppearance ? " from Appearance" : ""}`, async ({
    page,
  }) => {
    await page.route("**/ui/api/activity*", (route) => route.fulfill({ json: { events: [] } }));
    await openShell(page);
    if (fromAppearance) {
      await page.getByRole("button", { name: "Appearance", exact: true }).click();
      await page.keyboard.press("ControlOrMeta+k");
    } else await page.getByRole("button", { name: "Search" }).click();
    await page.getByPlaceholder("Search pages, connectors, tools…").fill("Activity");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(origin + "/activity");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Activity", exact: true })).toBeFocused();
  });
}

for (const alreadyOpen of [false, true]) {
  test(`palette Appearance action focuses its tab${alreadyOpen ? " when already open" : ""}`, async ({ page }) => {
    await openShell(page);
    const trigger = page.getByRole("button", { name: alreadyOpen ? "Appearance" : "Search", exact: alreadyOpen });
    await trigger.click();
    if (alreadyOpen) {
      await page.getByRole("tab", { name: "Light", exact: true }).focus();
      await page.keyboard.press("ControlOrMeta+k");
    }
    await page.getByPlaceholder("Search pages, connectors, tools…").fill("Appearance");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog", { name: "Search" })).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "Light", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });
}

test("appearance tabs use arrow keys and persist the selected scheme", async ({ page }) => {
  await openShell(page);
  const trigger = page.getByRole("button", { name: "Appearance", exact: true });
  await trigger.click();
  await expect(page.getByRole("dialog", { name: "Appearance" })).toBeVisible();
  await page.getByRole("tab", { name: "Light", exact: true }).click();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Dark", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("html")).toHaveAttribute("data-scheme", "dark");
  await expect(page.getByRole("tabpanel")).toHaveText("Dark surfaces");
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  const fresh = await page.context().newPage();
  await fresh.goto(origin);
  await expect(fresh.locator("html")).toHaveAttribute("data-scheme", "dark");
  await fresh.close();
});

test("closing a palette above Appearance restores both focus targets", async ({ page }) => {
  await openShell(page);
  const trigger = page.getByRole("button", { name: "Appearance", exact: true });
  await trigger.click();
  await page.getByRole("tab", { name: "Light", exact: true }).focus();
  await page.keyboard.press("ControlOrMeta+k");
  await expect(page.getByPlaceholder("Search pages, connectors, tools…")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Appearance" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Light", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("moving between two connectors' details focuses the new connector's heading, Back and Forward included", async ({
  page,
}) => {
  await openShell(page);
  const heading = (id: string) => page.locator(`#connectorHeading-${id}`);
  const open = async (name: string) => {
    await page.getByRole("button", { name: "Search" }).click();
    await page.getByPlaceholder("Search pages, connectors, tools…").fill(name);
    await expect(page.getByRole("option", { name, exact: true })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  };
  await open("GitHub");
  await expect(page).toHaveURL(origin + "/connectors/github#tools");
  await expect(heading("github")).toHaveText("GitHub");
  await expect(heading("github")).toBeFocused();
  await open("Linear");
  await expect(page).toHaveURL(origin + "/connectors/linear#tools");
  await expect(heading("linear")).toHaveText("Linear");
  await expect(heading("linear")).toBeFocused();
  await page.getByRole("button", { name: "Appearance", exact: true }).focus();
  await page.goBack();
  await expect(page).toHaveURL(origin + "/connectors/github#tools");
  await expect(heading("github")).toHaveText("GitHub");
  await expect(heading("github")).toBeFocused();
  await page.getByRole("button", { name: "Appearance", exact: true }).focus();
  await page.goForward();
  await expect(page).toHaveURL(origin + "/connectors/linear#tools");
  await expect(heading("linear")).toHaveText("Linear");
  await expect(heading("linear")).toBeFocused();
});

test("changing a connector's tab, by click or by Back, leaves focus where it is", async ({ page }) => {
  await openShell(page);
  await page.goto(origin + "/connectors/linear#tools");
  const heading = page.locator("#connectorHeading-linear");
  await expect(heading).toHaveText("Linear");
  const connection = page.getByRole("tab", { name: "Connection" });
  await connection.click();
  await expect(page).toHaveURL(origin + "/connectors/linear#connection");
  await expect(connection).toHaveAttribute("aria-selected", "true");
  await expect(connection).toBeFocused();
  await page.goBack();
  await expect(page).toHaveURL(origin + "/connectors/linear#tools");
  await expect(page.getByRole("tab", { name: "Tools" })).toHaveAttribute("aria-selected", "true");
  await expect(connection).toBeFocused();
  await page.goForward();
  await expect(page).toHaveURL(origin + "/connectors/linear#connection");
  await expect(connection).toHaveAttribute("aria-selected", "true");
  await expect(connection).toBeFocused();
  await expect(heading).not.toBeFocused();
});

const recordFocusins = (page: Page) =>
  page.evaluate(
    "if (!window.__focusins) document.addEventListener('focusin', (event) => window.__focusins.push(event.target.id || event.target.tagName), true); window.__focusins = []",
  );
const focusins = (page: Page) => page.evaluate("window.__focusins") as Promise<string[]>;

test("Back and Forward from a focused connector heading move focus onto the other connector's heading", async ({
  page,
}) => {
  await openShell(page);
  const heading = (id: string) => page.locator(`#connectorHeading-${id}`);
  for (const name of ["GitHub", "Linear"]) {
    await page.getByRole("button", { name: "Search" }).click();
    await page.getByPlaceholder("Search pages, connectors, tools…").fill(name);
    await expect(page.getByRole("option", { name, exact: true })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
  await expect(heading("linear")).toBeFocused();
  await recordFocusins(page);
  await page.goBack();
  await expect(page).toHaveURL(origin + "/connectors/github#tools");
  await expect.poll(() => focusins(page)).toEqual(["connectorHeading-github"]);
  await expect(heading("github")).toBeFocused();
  await recordFocusins(page);
  await page.goForward();
  await expect(page).toHaveURL(origin + "/connectors/linear#tools");
  await expect.poll(() => focusins(page)).toEqual(["connectorHeading-linear"]);
  await expect(heading("linear")).toBeFocused();
});

test("choosing the connector already shown from Search gives focus back instead of moving it to the heading", async ({
  page,
}) => {
  await openShell(page);
  await page.goto(origin + "/connectors/github#connection");
  const heading = page.locator("#connectorHeading-github");
  await expect(heading).toHaveText("GitHub");
  const search = page.getByRole("button", { name: "Search" });
  await search.click();
  await page.getByPlaceholder("Search pages, connectors, tools…").fill("GitHub");
  await expect(page.getByRole("option", { name: "GitHub", exact: true })).toBeVisible();
  await recordFocusins(page);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(origin + "/connectors/github#tools");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "Tools" })).toHaveAttribute("aria-selected", "true");
  expect(await focusins(page)).not.toContain("connectorHeading-github");
  await expect(search, "the palette's own focus return (#1540)").toBeFocused();
});

test("a same-path Search pick that removes the focused control lands on the newly selected tab", async ({ page }) => {
  await page.route("**/ui/api/activity*", (route) => route.fulfill({ json: { events: [] } }));
  await openShell(page);
  await page.goto(origin + "/connectors/github#activity");
  const refresh = page.locator("#refreshActivity");
  await expect(refresh).toBeEnabled();
  await refresh.focus();
  await expect(refresh).toBeFocused();
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByPlaceholder("Search pages, connectors, tools…").fill("GitHub");
  await expect(page.getByRole("option", { name: "GitHub", exact: true })).toBeVisible();
  await recordFocusins(page);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(origin + "/connectors/github#tools");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(refresh).toHaveCount(0);
  const tools = page.getByRole("tab", { name: "Tools" });
  await expect(tools).toHaveAttribute("aria-selected", "true");
  await expect(tools).toBeFocused();
  expect(await focusins(page)).not.toContain("connectorHeading-github");
});

test("a same-path Search pick's tab fallback yields to Back taken while Search is reopened during its exit", async ({
  page,
}) => {
  await page.route("**/ui/api/activity*", (route) => route.fulfill({ json: { events: [] } }));
  await openShell(page);
  await page.goto(origin + "/connectors/github#activity");
  await expect(page.locator("#refreshActivity")).toBeVisible();
  await page.evaluate("(document.activeElement ?? document.body).blur()");
  await page.keyboard.press("ControlOrMeta+k");
  const input = page.getByPlaceholder("Search pages, connectors, tools…");
  await input.fill("GitHub");
  await expect(page.getByRole("option", { name: "GitHub", exact: true })).toBeVisible();
  await page.evaluate(`(async () => {
    const press = (target, init) =>
      target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    press(document.activeElement, { key: "Enter" });
    await Promise.resolve();
    press(document.activeElement ?? document.body, { key: "k", ctrlKey: true, metaKey: true });
  })()`);
  await expect(page).toHaveURL(origin + "/connectors/github#tools");
  await expect(input).toBeFocused();
  await page.goBack();
  await expect(page).toHaveURL(origin + "/connectors/github#activity");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.evaluate(
    "new Promise((resolve) => { let n = 0; const tick = () => (++n < 20 ? requestAnimationFrame(tick) : resolve()); requestAnimationFrame(tick); })",
  );
  await expect(page).toHaveURL(origin + "/connectors/github#activity");
  await expect(page.getByRole("tab", { name: "Activity" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: "Tools" })).not.toBeFocused();
});

test("choosing the page already shown from Search closes only Search and returns focus as Escape does", async ({
  page,
}) => {
  await openShell(page);
  await page.getByRole("button", { name: "Appearance", exact: true }).click();
  const light = page.getByRole("tab", { name: "Light", exact: true });
  await light.focus();
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByPlaceholder("Search pages, connectors, tools…").fill("Endpoints");
  await expect(page.getByRole("option", { name: "Endpoints", exact: true })).toBeVisible();
  await recordFocusins(page);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Search" })).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Appearance" })).toBeVisible();
  await expect(page).toHaveURL(origin + "/endpoints");
  expect(await focusins(page)).not.toContain("endpointsHeading");
  await expect(light, "the palette's own focus return (#1540)").toBeFocused();
});

test("a same-path Search pick that changes the tab closes Appearance too and lands on the newly selected tab", async ({
  page,
}) => {
  await page.route("**/ui/api/activity*", (route) => route.fulfill({ json: { events: [] } }));
  await openShell(page);
  await page.goto(origin + "/connectors/github#activity");
  await expect(page.locator("#refreshActivity")).toBeVisible();
  await page.getByRole("button", { name: "Appearance", exact: true }).click();
  await page.getByRole("tab", { name: "Light", exact: true }).focus();
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByPlaceholder("Search pages, connectors, tools…").fill("GitHub");
  await expect(page.getByRole("option", { name: "GitHub", exact: true })).toBeVisible();
  await recordFocusins(page);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(origin + "/connectors/github#tools");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const tools = page.getByRole("tab", { name: "Tools" });
  await expect(tools).toHaveAttribute("aria-selected", "true");
  await expect(tools).toBeFocused();
  expect(await focusins(page)).not.toContain("connectorHeading-github");
});

const navLink = (href: string) => `document.querySelector('nav[aria-label="Operator pages"] a[href="${href}"]')`;

test("a palette pick and a page link clicked after it in the same task each write in order, and the link decides", async ({
  page,
}) => {
  await openShell(page);
  await page.goto(origin + "/connectors");
  await expect(page.locator("#connectionsHeading")).toBeVisible();
  await page.getByRole("button", { name: "Search" }).click();
  await page.getByPlaceholder("Search pages, connectors, tools…").fill("Activity");
  await expect(page.getByRole("option", { name: "Activity", exact: true })).toBeVisible();
  await page.evaluate(`(() => {
    [...document.querySelectorAll('[role="option"]')].find((option) => option.textContent.trim() === "Activity").click();
    ${navLink("/endpoints")}.click();
  })()`);
  await expect(page).toHaveURL(origin + "/endpoints");
  await expect(page.locator("#endpointsHeading")).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(origin + "/activity");
  await page.goBack();
  await expect(page).toHaveURL(origin + "/connectors");
  await expect(page.locator("#connectionsHeading")).toBeVisible();
});

test("a connector tab and a page link clicked after it in the same task each write in order, and the link decides", async ({
  page,
}) => {
  await page.route("**/ui/api/activity*", (route) => route.fulfill({ json: { events: [] } }));
  await openShell(page);
  await page.goto(origin + "/connectors/github#connection");
  await expect(page.locator("#connectorHeading-github")).toBeVisible();
  await expect(page.getByRole("tab", { name: "Activity" })).toBeVisible();
  await page.evaluate(`(() => {
    [...document.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent.trim() === "Activity").click();
    ${navLink("/endpoints")}.click();
  })()`);
  await expect(page).toHaveURL(origin + "/endpoints");
  await expect(page.locator("#endpointsHeading")).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(origin + "/connectors/github#activity");
  await page.goBack();
  await expect(page).toHaveURL(origin + "/connectors/github#connection");
  await expect(page.getByRole("tab", { name: "Connection" })).toHaveAttribute("aria-selected", "true");
});

test("choosing the page already shown from Search keeps its hash and Appearance, as Escape does", async ({ page }) => {
  await openShell(page);
  await page.goto(origin + "/endpoints#pool:team");
  await expect(page.locator("#endpointsHeading")).toBeVisible();
  await page.getByRole("button", { name: "Appearance", exact: true }).click();
  await page.getByRole("tab", { name: "Light", exact: true }).focus();
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByPlaceholder("Search pages, connectors, tools…").fill("Endpoints");
  await expect(page.getByRole("option", { name: "Endpoints", exact: true })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Search" })).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Appearance" })).toBeVisible();
  await expect(page).toHaveURL(origin + "/endpoints#pool:team");
});

test("reopening Search while a pick is still closing keeps its input focused, and each pick navigates once", async ({
  page,
}) => {
  await openShell(page);
  const input = page.getByPlaceholder("Search pages, connectors, tools…");
  const heading = (id: string) => page.locator(`#connectorHeading-${id}`);
  await page.keyboard.press("ControlOrMeta+k");
  await input.fill("GitHub");
  await expect(page.getByRole("option", { name: "GitHub", exact: true })).toBeVisible();
  await recordFocusins(page);
  await page.evaluate(
    "const push = history.pushState; history.pushState = function (...args) { history.pushState = push; push.apply(this, args); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })); }",
  );
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(origin + "/connectors/github#tools");
  await expect(page.getByRole("dialog", { name: "Search" })).toBeVisible();
  await expect(input).toBeFocused();
  await expect(heading("github")).toHaveText("GitHub");
  await expect(input).toHaveValue("");
  await input.fill("Linear");
  await expect(page.getByRole("option", { name: "Linear", exact: true })).toBeVisible();
  expect(await focusins(page)).not.toContain("connectorHeading-github");
  await expect(input).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(origin + "/connectors/linear#tools");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(heading("linear")).toHaveText("Linear");
  await expect(heading("linear")).toBeFocused();
  await page.goBack();
  await expect(page).toHaveURL(origin + "/connectors/github#tools");
  await page.goBack();
  await expect(page).toHaveURL(origin + "/endpoints");
});

const afterNextPush = (page: Page, script: string) =>
  page.evaluate(
    `const push = history.pushState; history.pushState = function (...args) { history.pushState = push; push.apply(this, args); ${script} }`,
  );

for (const [name, key] of [
  ["Shift", "{ key: 'Shift', shiftKey: true }"],
  ["a held Enter's repeat", "{ key: 'Enter', repeat: true }"],
] as const)
  test(`${name} pressed before a link's page renders leaves its heading to take focus`, async ({ page }) => {
    await openShell(page);
    await page.goto(origin + "/connectors");
    const link = page.locator('a[href="/connectors/github"]');
    await link.focus();
    await afterNextPush(
      page,
      `(document.activeElement ?? document).dispatchEvent(new KeyboardEvent('keydown', { ...${key}, bubbles: true, cancelable: true }));`,
    );
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(origin + "/connectors/github");
    await expect(page.locator("#connectorHeading-github")).toBeFocused();
  });

test("Tab onto a control that survives the navigation keeps it, and the heading yields", async ({ page }) => {
  await openShell(page);
  await page.goto(origin + "/connectors");
  await page.locator('a[href="/connectors/github"]').focus();
  await recordFocusins(page);
  await afterNextPush(
    page,
    "document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })); document.getElementById('searchTrigger').focus();",
  );
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(origin + "/connectors/github");
  await expect(page.locator("#connectorHeading-github")).toHaveText("GitHub");
  await expect(page.getByRole("button", { name: "Search" })).toBeFocused();
  expect(await focusins(page)).not.toContain("connectorHeading-github");
});

test("closing Search opened from a focused top-bar link returns focus to that link", async ({ page }) => {
  await openShell(page);
  const link = page.locator('nav[aria-label="Operator pages"] a[href="/activity"]');
  await link.focus();
  await page.keyboard.press("ControlOrMeta+k");
  await expect(page.getByPlaceholder("Search pages, connectors, tools…")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(link).toBeFocused();
});

const pressAfterLongTaskOpen = (page: Page, trigger: string, key: "Escape" | "Shift+Tab") =>
  page.evaluate(`(async () => {
    let frames = 0;
    requestAnimationFrame(() => frames++);
    const trigger = document.getElementById(${JSON.stringify(trigger)});
    trigger.focus();
    trigger.click();
    const until = performance.now() + 40;
    while (performance.now() < until);
    await Promise.resolve();
    const open = document.querySelectorAll('[role="dialog"]').length;
    const tab = ${JSON.stringify(key)} === "Shift+Tab";
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { key: tab ? "Tab" : "Escape", shiftKey: tab, bubbles: true, cancelable: true }),
    );
    return { open, frames };
  })()`);
const afterFrames = (page: Page) =>
  page.evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");

test("Search and Appearance opened at the end of a long task take an Escape or Shift+Tab sent before their first frame, keep focus moved inside, and leave the page once closed", async ({
  page,
}) => {
  await openShell(page);
  const search = page.getByRole("button", { name: "Search" });
  expect(await pressAfterLongTaskOpen(page, "searchTrigger", "Escape")).toEqual({ open: 1, frames: 0 });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(search).toBeFocused();

  expect(await pressAfterLongTaskOpen(page, "searchTrigger", "Shift+Tab")).toEqual({ open: 1, frames: 0 });
  const close = page.getByRole("button", { name: "Close dialog" });
  await expect(close).toBeFocused();
  await afterFrames(page);
  await expect(close).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(search).toBeFocused();

  const appearance = page.getByRole("button", { name: "Appearance" });
  expect(await pressAfterLongTaskOpen(page, "appearanceTrigger", "Escape")).toEqual({ open: 1, frames: 0 });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(appearance).toBeFocused();
});

test("Search and Appearance opened with nothing focused return focus to their triggers when they close", async ({
  page,
}) => {
  await openShell(page);
  const blur = () => page.evaluate("(document.activeElement ?? document.body).blur()");
  const search = page.getByRole("button", { name: "Search" });
  const input = page.getByPlaceholder("Search pages, connectors, tools…");

  await blur();
  await page.keyboard.press("ControlOrMeta+k");
  await expect(input).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(search).toBeFocused();

  await blur();
  await page.keyboard.press("ControlOrMeta+k");
  await input.fill("Endpoints");
  await expect(page.getByRole("option", { name: "Endpoints", exact: true })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(search).toBeFocused();

  await blur();
  await page.keyboard.press("ControlOrMeta+k");
  await input.fill("Appearance");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: "Light", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator("#searchTrigger:focus, #appearanceTrigger:focus")).toHaveCount(1);
});
