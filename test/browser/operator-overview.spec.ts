import { expect, test, type Page } from "@playwright/test";
import { accessTokens } from "../../src/access-tokens.js";
import { activityHistory } from "../../src/activity.js";
import type { OperatorUiContractV2 } from "../../src/operator-ui/contract.js";
import type { UiData } from "../../src/operator-ui/model.js";
import { memoryStorage } from "../../src/storage/memory.js";
import { OPERATOR_V2_SLOTS } from "../fixtures/operator-console.js";
import { OPERATOR_V2_MAINTAINER } from "../fixtures/operator-contract-v2.js";
import {
  createOperatorVisualFixture,
  operatorVisualVariant,
  VISUAL_NOW,
  VISUAL_ORIGIN,
  VISUAL_TOKEN,
} from "../fixtures/operator-visual.js";
import { createTestConnecta } from "../helpers.js";
import { machineAuth } from "../helpers/machine-auth.js";

let app: ReturnType<typeof createTestConnecta>;
let data: UiData;

test.beforeAll(async () => {
  const storage = memoryStorage();
  app = createTestConnecta({
    connectors: [],
    publicUrl: VISUAL_ORIGIN,
    auth: machineAuth(VISUAL_TOKEN),
    storage,
    logger: "silent",
    accessTokens: accessTokens(storage),
    activity: activityHistory({ store: { record() {}, list: async () => ({ events: [] }) } }),
  });
  data = operatorVisualVariant(await createOperatorVisualFixture()).data;
});
test.afterAll(async () => {
  await app.close();
});

const maintainer = () => structuredClone(OPERATOR_V2_MAINTAINER) as OperatorUiContractV2;

async function install(page: Page, contract: OperatorUiContractV2, served: UiData = data) {
  const sent: string[] = [];
  await page.clock.setFixedTime(new Date(VISUAL_NOW));
  await page.addInitScript(`localStorage.setItem("connecta:token", ${JSON.stringify(VISUAL_TOKEN)});
    window.__csp = []; document.addEventListener("securitypolicyviolation", event => window.__csp.push(event.effectiveDirective));`);
  await page.route(`${VISUAL_ORIGIN}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/ui/") && !path.startsWith("/ui/assets/")) sent.push(path);
    const member = contract.role === "member";
    if (path === "/ui/api/config") return route.fulfill({ json: contract });
    if (path === "/ui/data")
      return route.fulfill(
        member
          ? { status: 404, json: { error: "Not found" } }
          : { json: { ...served, viewerKey: contract.you.viewerKey } },
      );
    if (path.startsWith("/ui/connectors/"))
      return route.fulfill({
        json: { ...served.connectors.find((c) => c.id === path.split("/").pop()), viewerKey: contract.you.viewerKey },
      });
    if (path === "/health") return route.fulfill({ json: { status: "ok" } });
    if (path === "/ui/api/activity") return route.fulfill({ json: { events: [] } });
    if (path === "/ui/access-tokens") return route.fulfill({ json: OPERATOR_V2_SLOTS });
    const response = await app.fetch(new Request(route.request().url(), { headers: route.request().headers() }));
    return route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  });
  return sent;
}
const mapNode = (page: Page, id: string) => page.locator(`[data-node="${id}"]`);

async function checks(page: Page) {
  expect(await page.evaluate("window.__csp")).toEqual([]);
  expect(await page.evaluate(`document.querySelectorAll("#overviewView[style], #overviewView [style]").length`)).toBe(
    0,
  );
}

test("the overview is the maintainer's landing page, with health, attention and the map", async ({ page }) => {
  await install(page, maintainer());
  await page.goto(VISUAL_ORIGIN + "/");
  await expect(page.getByRole("heading", { name: "Overview", exact: true, level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: "Overview", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.locator(".overview-title .badge")).toHaveText("2 need attention");
  await expect(page.locator(".stat-label")).toHaveText(["Connectors", "Endpoints", "People · Agents"]);
  await expect(page.locator(".stat-number")).toHaveText(["5/6", "4", "5 · 2"]);
  await expect(page.getByRole("link", { name: "View endpoints", exact: true })).toHaveAttribute("href", "/endpoints");
  await expect(page.locator(".map-column")).toHaveText(["Callers7", "Endpoints4", "Connectors6", "Tools9"]);
  await expect(page.locator(".map-node")).toHaveCount(17);
  await expect(page.locator("svg.map-svg .map-edge.read-only")).toHaveCount(2);
  await expect(page.locator("svg.map-svg .map-edge.no-token")).toHaveCount(1);
  await expect(mapNode(page, "connector:notes")).toHaveClass(/problem-warn/);
  await checks(page);
});

test("per-caller status stays neutral in the map and offers no auth fix", async ({ page }) => {
  const contract = maintainer();
  contract.agents = [];
  for (const row of contract.live.connectors) {
    row.status = "per_caller";
    delete row.problem;
    row.tools = [];
  }
  const served = structuredClone(data);
  for (const row of served.connectors) {
    row.status = "per_caller";
    delete row.problem;
    delete row.credential;
    delete row.authorizationUrl;
    row.oauth = false;
    row.tools = [];
    row.toolCount = 0;
    if (row.overlay) {
      row.overlay.status = "per_caller";
      delete row.overlay.problem;
      row.overlay.tools = [];
    }
  }
  await install(page, contract, served);
  await page.goto(VISUAL_ORIGIN + "/");
  await expect(page.locator(".overview-title .badge")).toHaveText("No attention needed");
  await expect(mapNode(page, "connector:notes")).toContainText("Per caller");
  await expect(mapNode(page, "connector:notes")).not.toHaveClass(/problem-(warn|danger)/);
  await page.goto(VISUAL_ORIGIN + "/connectors/github#connection");
  await expect(page.getByText("Authenticates as each caller; verified on use.")).toBeVisible();
  await expect(page.getByText("Its secret is set in deployment config", { exact: false })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Copy fix prompt/ })).toHaveCount(0);
});

test("a principal refusal has caller-specific copy and no secret fix prompt", async ({ page }) => {
  const contract = maintainer();
  const served = structuredClone(data);
  const connector = served.connectors.find((row) => row.id === "github")!;
  connector.status = "auth_required";
  connector.problem = "caller_refused";
  connector.oauth = false;
  delete connector.credential;
  delete connector.authorizationUrl;
  if (connector.overlay) Object.assign(connector.overlay, { status: "auth_required", problem: "caller_refused" });
  const live = contract.live.connectors.find((row) => row.id === "github")!;
  Object.assign(live, { status: "auth_required", problem: "caller_refused" });
  await install(page, contract, served);
  await page.goto(VISUAL_ORIGIN + "/connectors/github#connection");
  await expect(page.getByText("This connector could not authenticate as you.", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: /Copy fix prompt/ })).toHaveCount(0);
  await expect(page.getByText("Its secret is set in deployment config", { exact: false })).toHaveCount(0);
});

test("each page's heading takes focus across the Overview, Endpoints and the connector pages", async ({ page }) => {
  await install(page, maintainer());
  await page.goto(VISUAL_ORIGIN + "/");
  const nav = page.getByRole("navigation", { name: "Operator pages" });
  await expect(page.locator("#overviewHeading")).toBeVisible();
  await nav.getByRole("link", { name: "Endpoints", exact: true }).click();
  await expect(page.locator("#endpointsHeading")).toBeFocused();
  await nav.getByRole("link", { name: "Overview", exact: true }).click();
  await expect(page.locator("#overviewHeading")).toBeFocused();
  await nav.getByRole("link", { name: "Connectors", exact: true }).click();
  await expect(page.locator("#connectionsHeading")).toBeFocused();
  await page.getByRole("link", { name: "GitHub", exact: true }).click();
  await expect(page.locator("#connectorHeading-github")).toBeFocused();
  await page.goBack();
  await expect(page.locator("#connectionsHeading")).toBeFocused();
  await nav.getByRole("link", { name: "Endpoints", exact: true }).click();
  await expect(page.locator("#endpointsHeading")).toBeFocused();
  await checks(page);
});

const CONNECTOR_HEADING = "connectorHeading-github";

const recordHeadings = `(() => {
  const pages = { overviewHeading: "/", connectionsHeading: "/connectors", endpointsHeading: "/endpoints", activityHeading: "/activity", ${JSON.stringify(
    CONNECTOR_HEADING,
  )}: "/connectors/github" };
  let current = location.pathname;
  let previous = current;
  const moved = (next) => {
    if (next === current) return;
    previous = current;
    current = next;
  };
  for (const method of ["pushState", "replaceState"]) {
    const write = history[method];
    history[method] = function (...args) {
      const result = write.apply(this, args);
      if (method === "pushState") moved(location.pathname);
      else current = location.pathname;
      return result;
    };
  }
  addEventListener("popstate", () => moved(location.pathname), true);
  window.__headings = { seen: 0, early: [] };
  const check = (node) => {
    if (!(node instanceof Element) || !node.isConnected) return;
    for (const heading of [node, ...node.querySelectorAll("[id]")]) {
      if (!Object.hasOwn(pages, heading.id)) continue;
      window.__headings.seen++;
      const page = pages[heading.id];
      if (page !== current && page !== previous) window.__headings.early.push(heading.id + " at " + location.pathname);
    }
  };
  const watch = (prototype, method, inserted) => {
    const original = prototype[method];
    prototype[method] = function (...args) {
      const nodes = inserted(args).flatMap((node) => (node instanceof DocumentFragment ? [...node.childNodes] : [node]));
      const result = original.apply(this, args);
      nodes.forEach(check);
      return result;
    };
  };
  watch(Node.prototype, "appendChild", (args) => [args[0]]);
  watch(Node.prototype, "insertBefore", (args) => [args[0]]);
  watch(Node.prototype, "replaceChild", (args) => [args[0]]);
  for (const method of ["append", "prepend", "replaceChildren", "before", "after", "replaceWith"])
    watch(Element.prototype, method, (args) => args);
})()`;

const recordedHeadings = (page: Page) =>
  page.evaluate("window.__headings") as Promise<{ seen: number; early: string[] }>;

const headingsBeforeTheirEntry = async (page: Page) => (await recordedHeadings(page)).early;

const navReady = (page: Page) =>
  expect(
    page.getByRole("navigation", { name: "Operator pages" }).getByRole("link", { name: "Endpoints" }),
  ).toBeVisible();

const settleOn = async (page: Page, path: string, heading: string) => {
  await expect(page).toHaveURL(VISUAL_ORIGIN + path);
  await expect(page.locator(`#${heading}`)).toBeVisible();
};

test("each page's heading enters the document only while its history entry is current or just left, and Back walks each page clicked", async ({
  page,
}) => {
  await install(page, maintainer());
  await page.goto(VISUAL_ORIGIN + "/");
  await expect(page.locator("#overviewHeading")).toBeVisible();
  await navReady(page);
  await page.evaluate(recordHeadings);
  await page.evaluate(`(async () => {
    const until = (find) => new Promise((resolve) => {
      const check = () => {
        const found = find();
        if (!found) return;
        observer.disconnect();
        resolve(found);
      };
      const observer = new MutationObserver(check);
      observer.observe(document, { subtree: true, childList: true, attributes: true });
      check();
    });
    const navLink = (href) => until(() => document.querySelector('nav[aria-label="Operator pages"] a[href="' + href + '"]'));
    for (let round = 0; round < 5; round++) {
      (await navLink("/")).click();
      await until(() => document.getElementById("overviewHeading"));
      (await navLink("/connectors")).click();
      (await until(() => document.querySelector('#connectionsView a[href="/connectors/github"]'))).click();
      await until(() => document.getElementById(${JSON.stringify(CONNECTOR_HEADING)}));
    }
  })()`);
  expect((await recordedHeadings(page)).seen).toBeGreaterThan(0);
  expect(await headingsBeforeTheirEntry(page)).toEqual([]);
  await settleOn(page, "/connectors/github", CONNECTOR_HEADING);
  await page.goBack();
  await settleOn(page, "/connectors", "connectionsHeading");
  await page.goBack();
  await settleOn(page, "/", "overviewHeading");
  await checks(page);
});

test("two top-bar clicks then a page link, issued at once, end on the link with history in click order", async ({
  page,
}) => {
  await install(page, maintainer());
  await page.goto(VISUAL_ORIGIN + "/connectors");
  await expect(page.locator("#connectionsView a[href='/connectors/github']")).toBeVisible();
  await navReady(page);
  await page.evaluate(recordHeadings);
  await page.evaluate(`(() => {
    const nav = (href) => document.querySelector('nav[aria-label="Operator pages"] a[href="' + href + '"]');
    const github = document.querySelector('#connectionsView a[href="/connectors/github"]');
    nav("/connectors").click();
    nav("/endpoints").click();
    github.click();
  })()`);
  await settleOn(page, "/connectors/github", CONNECTOR_HEADING);
  expect(await headingsBeforeTheirEntry(page)).toEqual([]);
  await page.goBack();
  await settleOn(page, "/endpoints", "endpointsHeading");
  await page.goBack();
  await settleOn(page, "/connectors", "connectionsHeading");
});

test("a top-bar click then a palette pick end on the pick with history in that order", async ({ page }) => {
  await install(page, maintainer());
  await page.goto(VISUAL_ORIGIN + "/connectors");
  await expect(page.locator("#connectionsHeading")).toBeVisible();
  await navReady(page);
  await page.evaluate(recordHeadings);
  await page.evaluate(`(() => {
    document.querySelector('nav[aria-label="Operator pages"] a[href="/endpoints"]').click();
    document.querySelector('button[aria-label="Search ⌘K"]').click();
  })()`);
  await page.getByPlaceholder("Search pages, connectors, tools…").fill("activity");
  await page.getByRole("option", { name: "Activity", exact: true }).click();
  await settleOn(page, "/activity", "activityHeading");
  expect(await headingsBeforeTheirEntry(page)).toEqual([]);
  await page.goBack();
  await settleOn(page, "/endpoints", "endpointsHeading");
  await page.goBack();
  await settleOn(page, "/connectors", "connectionsHeading");
});

test("a top-bar click then browser Back, issued at once, end where Back leads with the click forward", async ({
  page,
}) => {
  await install(page, maintainer());
  await page.goto(VISUAL_ORIGIN + "/");
  await page.getByRole("navigation", { name: "Operator pages" }).getByRole("link", { name: "Connectors" }).click();
  await settleOn(page, "/connectors", "connectionsHeading");
  await page.evaluate(recordHeadings);
  await page.evaluate(`(() => {
    document.querySelector('nav[aria-label="Operator pages"] a[href="/endpoints"]').click();
    history.back();
  })()`);
  await settleOn(page, "/connectors", "connectionsHeading");
  expect(await headingsBeforeTheirEntry(page)).toEqual([]);
  await page.goForward();
  await settleOn(page, "/endpoints", "endpointsHeading");
  await page.goBack();
  await page.goBack();
  await settleOn(page, "/", "overviewHeading");
});

test("a matrix cell opens its tools beside it and hands focus back when it closes", async ({ page }) => {
  await install(page, maintainer());
  await page.goto(VISUAL_ORIGIN + "/connectors?view=matrix");
  const chip = page.locator(".matrix-chip").first();
  const popover = page.locator(".matrix-popover");
  await chip.click();
  await expect(chip).toHaveAttribute("aria-expanded", "true");
  await expect(popover).toBeFocused();
  await expect(popover).toHaveAttribute("data-placement", /^(below|above|inline)$/);
  await expect(popover.locator(".matrix-popover-runs")).toContainText("Runs as");
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(chip).toBeFocused();
  await expect(chip).toHaveAttribute("aria-expanded", "false");
  await chip.click();
  await expect(popover).toBeFocused();
  await page.getByRole("heading", { name: "Connectors", exact: true, level: 1 }).click();
  await expect(popover).toHaveCount(0);
  await chip.click();
  await expect(popover).toBeVisible();
  await chip.click();
  await expect(popover).toHaveCount(0);
  await checks(page);
});

test("a read-only endpoint's cell says its tools are not known yet until the catalog loads, then shows what they do", async ({
  page,
}) => {
  const contract = maintainer();
  const { viewerKey } = contract.you;
  const github = { ...data.connectors.find((c) => c.id === "github")!, viewerKey };
  const live = contract.live.connectors.find((c) => c.id === "github")!;
  let answer!: () => void;
  const catalog = new Promise<void>((resolve) => (answer = resolve));
  await install(page, contract);
  await page.route(`${VISUAL_ORIGIN}/ui/connectors/github**`, async (route) => {
    if (new URL(route.request().url()).searchParams.get("observation") === "stored") {
      const stored = { tools: [], observedAgeMs: 1_000 };
      return route.fulfill({ json: { ...github, ...stored, overlay: { ...live, ...stored } } });
    }
    await catalog;
    return route.fulfill({ json: { ...github, overlay: live } });
  });
  await page.goto(VISUAL_ORIGIN + "/connectors?view=matrix");
  const chip = page.getByRole("button", { name: /^GitHub on support:/ });
  await expect(chip).toHaveAccessibleName(/unknown live tool coverage/);
  await chip.click();
  const popover = page.locator(".matrix-popover");
  const tool = popover.locator(".matrix-popover-tools li");
  await expect(tool).toHaveText(["readnot known yet"]);
  await expect(tool).not.toHaveClass(/refused/);
  answer();
  await expect(chip).not.toHaveAccessibleName(/unknown/);
  await expect(tool).toHaveText(["readread"]);
  await checks(page);
});

test("the map lights a node's paths, moves focus by arrow key and follows a node's link", async ({ page }) => {
  await install(page, maintainer());
  await page.goto(VISUAL_ORIGIN + "/");
  const svg = page.locator("svg.map-svg");
  const notes = mapNode(page, "connector:notes");
  await notes.locator(".map-box").first().hover();
  await expect(svg).toHaveClass(/tracing/);
  await expect(notes).toHaveClass(/lit/);
  await expect(page.locator("#mapTrace")).toHaveText((await notes.getAttribute("aria-label"))!);
  await page.mouse.move(0, 0);
  await expect(svg).not.toHaveClass(/tracing/);
  await expect(page.locator("#mapTrace")).toHaveClass(/idle/);

  const stops = page.locator('[data-node][tabindex="0"]');
  await expect(stops).toHaveCount(1);
  const callers = await page
    .locator("[data-node]")
    .evaluateAll((all) =>
      all.map((node) => node.getAttribute("data-node")!).filter((id) => /^(person|agent):/.test(id)),
    );
  await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(`[data-node="${callers[0]}"]`)});
    node.focus();
    node.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  })()`);
  await expect(mapNode(page, callers[1]!)).toBeFocused();
  await expect(mapNode(page, callers[1]!)).toHaveAttribute("tabindex", "0");
  await page.keyboard.press("ArrowUp");
  await expect(mapNode(page, callers[0]!)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(mapNode(page, callers[1]!)).toBeFocused();
  await expect(stops).toHaveCount(1);
  await page.keyboard.press("ArrowRight");
  const endpoint = page.locator('[data-node^="endpoint:"]:focus');
  await expect(endpoint).toHaveCount(1);
  const href = (await endpoint.getAttribute("href"))!;
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(VISUAL_ORIGIN + href);
  await expect(page.locator("#endpointsHeading")).toBeFocused();
  const key = href.split("#")[1]!;
  await expect(page.locator(`[data-endpoint="${key}"] .endpoint-toggle`)).toHaveAttribute("aria-expanded", "true");
  await page.goBack();
  await expect(page.locator(".map-node")).toHaveCount(17);
  await checks(page);
});
