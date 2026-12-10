import { expect, test, type Page } from "@playwright/test";
import { accessTokens } from "../../src/access-tokens.js";
import { activityHistory } from "../../src/activity.js";
import type { OperatorUiContractV2 } from "../../src/operator-ui/contract.js";
import type { UiData } from "../../src/operator-ui/model.js";
import { OPERATOR_V2_MEMBER } from "../fixtures/operator-contract-v2.js";
import { memoryStorage } from "../../src/storage/memory.js";
import { crowdedMaintainer, memberWithNotes, OPERATOR_V2_SLOTS } from "../fixtures/operator-console.js";
import {
  createOperatorVisualFixture,
  operatorVisualVariant,
  VISUAL_NOW,
  VISUAL_ORIGIN,
  VISUAL_TOKEN,
} from "../fixtures/operator-visual.js";
import { createTestConnecta } from "../helpers.js";
import { machineAuth } from "../helpers/machine-auth.js";

// UI-3 of #834 in the browser: who can use each endpoint, agent token slots,
// and the member page. API reads are intercepted with the v2 fixtures; HTML
// and assets come from a real deployment, so its production CSP applies.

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
  // `/ui/data` for the frozen maintainer: the same connectors, tokens available.
  data = operatorVisualVariant(await createOperatorVisualFixture()).data;
});
test.afterAll(async () => {
  await app.close();
});

const PRIVATE_404 = { status: 404, json: { error: "Not found" } };
const SECRET = "cta_ui834-console-secret-0000000000000000";

interface Sent {
  method: string;
  path: string;
  body: string | null;
}

/** A JSON answer, or `body` for raw bytes such as a truncated response. */
type Answer = { status?: number; json?: unknown; body?: string } | undefined;
type Handler = (request: Sent) => Answer | Promise<Answer>;

/**
 * Serve one contract and record every operator request. `handle` answers
 * mutations; anything it leaves alone falls through to the fixtures.
 */
async function install(
  page: Page,
  contract: unknown,
  handle: Handler = () => undefined,
  {
    clock = "fixed",
    signedIn = true,
  }: {
    /** "installed" lets a test move time forward with `page.clock.fastForward`. */
    clock?: "fixed" | "installed";
    /** false opens at the sign-in gate with no stored bearer. */
    signedIn?: boolean;
  } = {},
) {
  const sent: Sent[] = [];
  if (clock === "fixed") await page.clock.setFixedTime(new Date(VISUAL_NOW));
  else await page.clock.install({ time: new Date(VISUAL_NOW) });
  await page.addInitScript(`${signedIn ? `localStorage.setItem("connecta:token", ${JSON.stringify(VISUAL_TOKEN)});` : ""}
    window.__csp = []; document.addEventListener("securitypolicyviolation", event => window.__csp.push(event.effectiveDirective));`);
  await page.route(`${VISUAL_ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path.startsWith("/ui/") && !path.startsWith("/ui/assets/")) {
      const request = { method: route.request().method(), path: path + url.search, body: route.request().postData() };
      sent.push(request);
      const answer = await handle(request);
      if (answer?.body !== undefined) {
        return route.fulfill({ status: answer.status ?? 200, contentType: "application/json", body: answer.body });
      }
      if (answer) return route.fulfill({ status: answer.status ?? 200, json: answer.json });
    }
    const member = (contract as OperatorUiContractV2).role === "member";
    if (path === "/ui/api/config") return route.fulfill({ json: contract });
    if (path === "/ui/data")
      return route.fulfill(
        member ? PRIVATE_404 : { json: { ...data, viewerKey: (contract as OperatorUiContractV2).you.viewerKey } },
      );
    if (path.startsWith("/ui/connectors/"))
      return route.fulfill(
        member
          ? PRIVATE_404
          : {
              json: {
                ...data.connectors.find((c) => c.id === path.split("/").pop()),
                viewerKey: (contract as OperatorUiContractV2).you.viewerKey,
              },
            },
      );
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

const mutations = (sent: Sent[]) => sent.filter((r) => r.method !== "GET").map((r) => `${r.method} ${r.path}`);

/** Records the id (or tag) of every element that takes focus, from page load on. */
async function recordFocus(page: Page) {
  await page.addInitScript(`window.__focusins = [];
    document.addEventListener("focusin", (event) => window.__focusins.push(event.target.id || event.target.tagName), true);`);
}

const focusRecord = (page: Page) => page.evaluate("window.__focusins") as Promise<string[]>;
const clearFocusRecord = (page: Page) => page.evaluate("window.__focusins.length = 0");

/**
 * Runs the timers a committed render queued. A focus command waits one timer
 * after its render commits, and is scheduled by tasks the fake clock does not
 * hold, so each round lets those tasks run and then advances the clock.
 */
async function runFocusCallbacks(page: Page) {
  for (let round = 0; round < 5; round++) {
    await page.evaluate(
      "new Promise((resolve) => { const channel = new MessageChannel(); channel.port1.onmessage = () => resolve(); channel.port2.postMessage(0); })",
    );
    await page.clock.runFor(50);
  }
}

/** Chromium keeps reporting the test tab visible, so these stand in for leaving and returning to it. */
const leaveTab = (page: Page) =>
  page.evaluate(`Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));`);
const returnToTab = (page: Page) =>
  page.evaluate(`delete document.visibilityState;
    document.dispatchEvent(new Event("visibilitychange"));`);

async function noCsp(page: Page) {
  expect(await page.evaluate("window.__csp")).toEqual([]);
}

test.describe("agent tokens", () => {
  /** Answers issue, rotate and revoke the way P3's routes do. */
  const slots: Handler = ({ method, path }) => {
    const match = /^\/ui\/access-tokens\/([a-z0-9_-]+)$/.exec(path);
    if (!match) return undefined;
    const name = match[1]!;
    if (method === "POST")
      return {
        json: {
          token: SECRET,
          agent: { name, state: "issued", issuedAt: VISUAL_NOW, revision: `${name}IssuedRevision` },
        },
      };
    if (method === "DELETE") {
      return { json: { agent: { name, state: "revoked", revokedAt: VISUAL_NOW, revision: `${name}RevokedRevision` } } };
    }
    return undefined;
  };

  test("issue shows the secret once in a dialog; rotate and revoke confirm first", async ({ page }) => {
    const sent = await install(page, crowdedMaintainer(), slots);
    await page.goto(VISUAL_ORIGIN + "/tokens");
    await page.getByRole("button", { name: "Issue triage's token", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New token for triage", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("You won't see this token again.");
    await expect(dialog.locator("#createdToken")).toHaveText(SECRET);
    // Focus starts inside the dialog, on its first control.
    await expect(dialog.getByRole("button", { name: "Copy token", exact: true })).toBeFocused();
    await expect(page.locator('tr[data-agent="triage"] .badge')).toHaveText("Issued");
    await dialog.getByRole("button", { name: "I stored it", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(await page.content()).not.toContain(SECRET);
    // Back on the row, whose primary action is now Rotate.
    const rotate = page.getByRole("button", { name: "Rotate triage's token", exact: true });
    await expect(rotate).toBeFocused();
    // Rotate asks first, in the row, with focus on Cancel; Escape on the dialog also drops the secret.
    await rotate.click();
    const rotateQuestion = page.getByRole("group", { name: /^Rotate triage's token\?/ });
    await expect(rotateQuestion).toBeVisible();
    await expect(page.locator("#confirm-cancel-token-triage")).toBeFocused();
    await rotateQuestion.getByRole("button", { name: "Rotate", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "New token for triage", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("#createdToken")).toHaveCount(0);
    expect(await page.content()).not.toContain(SECRET);
    await expect(rotate).toBeFocused();
    // A cancelled question sends nothing and hands focus back; Escape cancels too.
    const revoke = page.getByRole("button", { name: "Revoke simon-ada's token", exact: true });
    await revoke.click();
    const revokeQuestion = page.getByRole("group", { name: /^Revoke simon-ada's token\?/ });
    await revokeQuestion.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(revokeQuestion).toHaveCount(0);
    await expect(revoke).toBeFocused();
    await revoke.click();
    await page.keyboard.press("Escape");
    await expect(revokeQuestion).toHaveCount(0);
    await expect(revoke).toBeFocused();
    await revoke.click();
    await revokeQuestion.getByRole("button", { name: "Revoke", exact: true }).click();
    await expect(page.locator('tr[data-agent="simon-ada"] .badge')).toHaveText("Revoked");
    await expect(page.locator("#tokenNotice")).toHaveText("simon-ada's token revoked.");
    await expect(page.getByRole("button", { name: "Issue simon-ada's token", exact: true })).toBeVisible();
    expect(mutations(sent)).toEqual([
      "POST /ui/access-tokens/triage",
      "POST /ui/access-tokens/triage",
      "DELETE /ui/access-tokens/simon-ada",
    ]);
    await noCsp(page);
  });
});

test.describe("agent tokens across navigation", () => {
  /** Holds one request until `release` runs, then answers it. */
  async function hold(page: Page, method: string, path: string, answer: () => unknown) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let arrived!: () => void;
    const entered = new Promise<void>((resolve) => (arrived = resolve));
    const answered: string[] = [];
    await page.route(`${VISUAL_ORIGIN}${path}`, async (route) => {
      if (route.request().method() !== method) return route.fallback();
      arrived();
      await released;
      await route.fulfill({ json: answer() });
      answered.push(`${method} ${path}`);
    });
    return { entered, release, answered };
  }

  test("an issue started before leaving Tokens still completes, and the page is usable on return", async ({ page }) => {
    await install(page, crowdedMaintainer());
    const issued = { name: "triage", state: "issued", issuedAt: VISUAL_NOW, revision: "triageIssuedRevision" };
    const slow = await hold(page, "POST", "/ui/access-tokens/triage", () => ({ token: SECRET, agent: issued }));
    await page.goto(VISUAL_ORIGIN + "/tokens");
    await page.getByRole("button", { name: "Issue triage's token", exact: true }).click();
    await slow.entered;
    await page.getByRole("link", { name: "Overview", exact: true }).click();
    await expect(page.locator("#overviewHeading")).toBeFocused();
    slow.release();
    await expect.poll(() => slow.answered).toEqual(["POST /ui/access-tokens/triage"]);
    await page.getByRole("link", { name: "Tokens", exact: true }).click();
    await expect(page.locator('tr[data-agent="triage"] .badge')).toHaveText("Issued");
    await expect(page.getByRole("button", { name: "Rotate triage's token", exact: true })).toBeEnabled();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await page.content()).not.toContain(SECRET);
    await noCsp(page);
  });

  test("Escape on a token dialog that opens over Search closes only the token dialog", async ({ page }) => {
    await install(page, crowdedMaintainer());
    const issued = { name: "triage", state: "issued", issuedAt: VISUAL_NOW, revision: "triageIssuedRevision" };
    const slow = await hold(page, "POST", "/ui/access-tokens/triage", () => ({ token: SECRET, agent: issued }));
    await page.goto(VISUAL_ORIGIN + "/tokens");
    await page.getByRole("button", { name: "Issue triage's token", exact: true }).click();
    await slow.entered;
    await page.keyboard.press("ControlOrMeta+k");
    const search = page.getByPlaceholder("Search pages, connectors, tools…");
    await expect(search).toBeFocused();
    slow.release();
    const dialog = page.getByRole("dialog", { name: "New token for triage", exact: true });
    await expect(dialog.getByRole("button", { name: "Copy token", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(search).toHaveCount(1);
    await expect(page.getByRole("dialog", { name: "Search" })).toBeVisible();
  });

  test("a token list read started before leaving Tokens still settles", async ({ page }) => {
    await install(page, crowdedMaintainer());
    const listed = page.waitForResponse(
      (response) => response.url().endsWith("/ui/access-tokens") && response.request().method() === "GET",
    );
    await page.goto(VISUAL_ORIGIN + "/tokens");
    await listed;
    await expect(page.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
    const slow = await hold(page, "GET", "/ui/access-tokens", () => OPERATOR_V2_SLOTS);
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await slow.entered;
    await page.getByRole("link", { name: "Endpoints", exact: true }).click();
    await expect(page.locator("#endpointsHeading")).toBeFocused();
    slow.release();
    await page.getByRole("link", { name: "Tokens", exact: true }).click();
    await expect(page.locator("#tokenList")).toHaveAttribute("aria-busy", "false");
    await expect(page.locator('tr[data-agent="triage"]')).toBeVisible();
    await expect(page.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
    await noCsp(page);
  });
});

test("endpoints and matrix columns are told apart by pool, each with the URL its callers use", async ({ page }) => {
  await install(page, crowdedMaintainer());
  await page.goto(VISUAL_ORIGIN + "/endpoints#pool:team");
  const rows = page.locator("[data-endpoint]");
  await expect(rows).toHaveCount(4);
  expect(await rows.evaluateAll((all) => all.map((row) => row.getAttribute("data-endpoint")))).toEqual([
    "default",
    "pool:ada",
    "pool:support",
    "pool:team",
  ]);
  const row = (key: string) => page.locator(`[data-endpoint="${key}"]`);
  await expect(row("pool:team").locator(".endpoint-toggle")).toHaveAttribute("aria-expanded", "true");
  for (const key of ["default", "pool:ada", "pool:support"])
    await expect(row(key).locator(".endpoint-toggle")).toHaveAttribute("aria-expanded", "false");
  await expect(rows.locator(".endpoint-toggle")).toHaveText(["Default", "ada", "support", "team"]);
  for (const [key, kind, path] of [
    ["default", "People", "/mcp"],
    ["pool:ada", "Agents", "/agent/ada"],
    ["pool:support", "People", "/mcp"],
    ["pool:team", "People", "/mcp"],
  ] as const) {
    const lines = row(key).locator(".endpoint-urls .endpoint");
    await expect(lines).toHaveCount(1);
    await expect(lines.locator(".endpoint-kind")).toHaveText(kind);
    await expect(lines.locator("code")).toHaveText(VISUAL_ORIGIN + path);
  }
  await expect(page.getByRole("group", { name: "Who can use support", exact: true })).toHaveCount(1);
  const setup = page.getByRole("dialog", { name: "Client setup", exact: true });
  for (const [label, line] of [
    ["ada", `claude mcp add --transport http production-ada ${VISUAL_ORIGIN}/agent/ada`],
    ["support", `claude mcp add --transport http production ${VISUAL_ORIGIN}/mcp`],
  ] as const) {
    await page.getByRole("button", { name: `Client setup for ${label}`, exact: true }).click();
    await expect(setup.locator(".setup-code")).toHaveText(line);
    await page.keyboard.press("Escape");
    await expect(setup).toHaveCount(0);
  }

  await page.goto(VISUAL_ORIGIN + "/connectors?view=matrix");
  const matrix = page.getByRole("table", { name: "Connectors by endpoint" });
  await expect(matrix.locator("thead th")).toHaveText(["Connector", "Default", "ada", /^support/, "team"]);
  await expect(matrix.getByRole("button", { name: "GitHub on support: 1 of 2 live tools, read-only" })).toBeVisible();
  await expect(matrix.getByRole("button", { name: "GitHub on team: 1 of 2 live tools" })).toBeVisible();
  await noCsp(page);
});

test("the member credential form submits named fields and masks its secret input", async ({ page }) => {
  const sent = await install(page, memberWithNotes(["save"]), ({ method, path }) =>
    method === "PUT" && path === "/ui/credentials/notes" ? { json: { ok: true } } : undefined,
  );
  await page.goto(VISUAL_ORIGIN + "/");
  await page.getByRole("button", { name: "Add credential Notes", exact: true }).click();
  await page.getByLabel("Workspace", { exact: true }).fill("acme");
  const token = page.getByLabel("Token", { exact: true });
  await expect(token).toHaveAttribute("type", "password");
  await token.fill("secret_ui834_member_value");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .poll(() => sent.filter((r) => r.method === "PUT").map((r) => ({ ...r, body: JSON.parse(r.body!) })))
    .toEqual([
      {
        method: "PUT",
        path: "/ui/credentials/notes",
        body: { values: { workspace: "acme", token: "secret_ui834_member_value" } },
      },
    ]);
});

const SOURCES = [
  { id: "team", title: "Team store", scheme: "store" },
  { id: "ops", title: "Ops store", scheme: "ops" },
];
const LOCKED = 'Secret source "Ops store" is locked, so credential field "token" could not be read.';

/** A connector's detail row with a credential card, as a maintainer's `/ui/connectors/<id>` answers it. */
function withCredential(id: string, credential: Record<string, unknown>, permissions: Record<string, boolean>) {
  const contract = crowdedMaintainer();
  return {
    json: {
      ...data.connectors.find((c) => c.id === id),
      viewerKey: contract.you.viewerKey,
      permissions: { use: true, manageSharedAuth: false, connectPersonal: false, ...permissions },
      credential,
    },
  };
}

test("a maintainer binds shared credential fields to secret sources, mixes them with values and reads each refusal", async ({
  page,
}) => {
  const card = {
    label: "GitHub login",
    fields: [
      {
        name: "workspace",
        label: "Workspace",
        inputType: "text",
        configured: true,
        updatedAt: VISUAL_NOW,
        binding: { source: "team", sourceTitle: "Team store", reference: "store://team/github/workspace" },
      },
      {
        name: "token",
        label: "Token",
        inputType: "password",
        configured: true,
        lastFour: "9f2a",
        updatedAt: VISUAL_NOW,
      },
    ],
    configured: true,
    removable: true,
    testable: true,
    secretSources: SOURCES,
  };
  const refused: Answer = {
    status: 400,
    json: { error: "workspace: refused", problem: "secret_reference_not_allowed" },
  };
  const locked: Answer = { json: { saved: false, failure: "source", message: LOCKED, retryable: true } };
  const answers: Answer[] = [refused, locked, refused, locked, locked, locked, { json: { saved: true } }];
  const sent = await install(page, crowdedMaintainer(), ({ method, path }) => {
    if (method === "GET" && path.startsWith("/ui/connectors/github"))
      return withCredential("github", card, { manageSharedAuth: true });
    if (method === "PUT" && path === "/ui/credentials/github") return answers.shift();
    return undefined;
  });
  await page.goto(VISUAL_ORIGIN + "/connectors/github#auth");
  const form = page.locator("#credential-github");
  await expect(form.locator('[data-credential-binding="team"]')).toContainText("From Team store");
  await expect(form.locator('[data-credential-binding="team"]')).toContainText("store://team/github/workspace");
  await form.getByRole("button", { name: "Replace", exact: true }).click();

  const mode = (field: string, name: "Value" | "Reference") =>
    form.getByRole("group", { name: `How to supply ${field}` }).getByRole("button", { name, exact: true });
  await expect(mode("Workspace", "Reference")).toHaveAttribute("aria-pressed", "true");
  await expect(mode("Token", "Value")).toHaveAttribute("aria-pressed", "true");
  await expect(form.getByRole("combobox", { name: "Workspace source" })).toHaveValue("team");
  const workspace = form.getByRole("textbox", { name: "Workspace reference" });
  await expect(workspace).toHaveValue("store://team/github/workspace");
  const token = form.getByLabel("Token", { exact: true });
  await expect(token).toHaveAttribute("type", "password");
  await token.fill("ghp_console_value_0001");

  await form.getByRole("button", { name: "Test and save", exact: true }).click();
  await expect(form.locator("#credentialNotice-github")).toHaveText(
    "Not saved. A reference points outside what its source may read for this deployment.",
  );
  await expect(form.getByRole("button", { name: "Save without testing", exact: true })).toHaveCount(0);

  await workspace.fill("store://team/github/workspace-2");
  await mode("Token", "Reference").focus();
  await page.keyboard.press("Enter");
  await expect(mode("Token", "Reference")).toHaveAttribute("aria-pressed", "true");
  await expect(form.getByLabel("Token", { exact: true })).toHaveCount(0);
  await form.getByRole("combobox", { name: "Token source" }).selectOption({ label: "Ops store" });
  const tokenReference = form.getByRole("textbox", { name: "Token reference" });
  await expect(tokenReference).toHaveAttribute("placeholder", "ops:…");
  await tokenReference.fill("ops://deploy/github/token");
  await form.getByRole("button", { name: "Test and save", exact: true }).click();
  const lockedNotice = `Not saved. ${LOCKED} You can save it anyway, unverified.`;
  const untested = form.getByRole("button", { name: "Save without testing", exact: true });
  await expect(form.locator("#credentialNotice-github")).toHaveText(lockedNotice);
  await expect(untested).toHaveCount(1);

  await form.getByRole("button", { name: "Test and save", exact: true }).click();
  await expect(form.locator("#credentialNotice-github")).toHaveText(
    "Not saved. A reference points outside what its source may read for this deployment.",
  );
  await expect(untested).toHaveCount(0);

  await mode("Workspace", "Value").click();
  await expect(form.getByRole("textbox", { name: "Workspace reference" })).toHaveCount(0);
  await form.getByLabel("Workspace", { exact: true }).fill("acme");
  await form.getByRole("button", { name: "Test and save", exact: true }).click();
  await expect(form.locator("#credentialNotice-github")).toHaveText(lockedNotice);
  await expect(untested).toHaveCount(1);
  await tokenReference.fill("ops://deploy/github/token-2");
  await expect(untested).toHaveCount(0);

  await form.getByRole("button", { name: "Test and save", exact: true }).click();
  await expect(form.locator("#credentialNotice-github")).toHaveText(lockedNotice);
  await expect(untested).toHaveCount(1);
  await mode("Token", "Value").click();
  await expect(untested).toHaveCount(0);
  await form.getByLabel("Token", { exact: true }).fill("ghp_console_value_0002");

  await form.getByRole("button", { name: "Test and save", exact: true }).click();
  await expect(form.locator("#credentialNotice-github")).toHaveText(lockedNotice);
  await untested.click();
  await expect(form.locator("#credentialNotice-github")).toHaveText("Credential saved without a test.");

  expect(sent.filter((r) => r.method === "PUT").map((r) => ({ path: r.path, body: JSON.parse(r.body!) }))).toEqual([
    {
      path: "/ui/credentials/github",
      body: {
        values: { token: "ghp_console_value_0001" },
        bindings: { workspace: { source: "team", reference: "store://team/github/workspace" } },
        verify: "test",
      },
    },
    {
      path: "/ui/credentials/github",
      body: {
        values: {},
        bindings: {
          workspace: { source: "team", reference: "store://team/github/workspace-2" },
          token: { source: "ops", reference: "ops://deploy/github/token" },
        },
        verify: "test",
      },
    },
    {
      path: "/ui/credentials/github",
      body: {
        values: {},
        bindings: {
          workspace: { source: "team", reference: "store://team/github/workspace-2" },
          token: { source: "ops", reference: "ops://deploy/github/token" },
        },
        verify: "test",
      },
    },
    {
      path: "/ui/credentials/github",
      body: {
        values: { workspace: "acme" },
        bindings: { token: { source: "ops", reference: "ops://deploy/github/token" } },
        verify: "test",
      },
    },
    {
      path: "/ui/credentials/github",
      body: {
        values: { workspace: "acme" },
        bindings: { token: { source: "ops", reference: "ops://deploy/github/token-2" } },
        verify: "test",
      },
    },
    {
      path: "/ui/credentials/github",
      body: { values: { workspace: "acme", token: "ghp_console_value_0002" }, verify: "test" },
    },
    {
      path: "/ui/credentials/github",
      body: { values: { workspace: "acme", token: "ghp_console_value_0002" } },
    },
  ]);
  await noCsp(page);
});

test("Save without testing saves only the candidate its failed test ran on, withdrawing the offer once the form differs", async ({
  page,
}) => {
  const card = {
    label: "GitHub login",
    fields: [
      { name: "workspace", label: "Workspace", inputType: "text", configured: true, updatedAt: VISUAL_NOW },
      {
        name: "token",
        label: "Token",
        inputType: "password",
        configured: true,
        lastFour: "9f2a",
        updatedAt: VISUAL_NOW,
      },
    ],
    configured: true,
    removable: true,
    testable: true,
    secretSources: SOURCES,
  };
  const locked: Answer = { json: { saved: false, failure: "source", message: LOCKED, retryable: true } };
  const waiting: Array<(answer: Answer) => void> = [];
  const sent = await install(page, crowdedMaintainer(), ({ method, path, body }) => {
    if (method === "GET" && path.startsWith("/ui/connectors/github"))
      return withCredential("github", card, { manageSharedAuth: true });
    if (method === "PUT" && path === "/ui/credentials/github") {
      if (!JSON.parse(body!).verify) return { json: { saved: true } };
      return new Promise<Answer>((resolve) => waiting.push(resolve));
    }
    return undefined;
  });
  await page.goto(VISUAL_ORIGIN + "/connectors/github#auth");
  const form = page.locator("#credential-github");
  await form.getByRole("button", { name: "Replace", exact: true }).click();
  const mode = (field: string, name: "Value" | "Reference") =>
    form.getByRole("group", { name: `How to supply ${field}` }).getByRole("button", { name, exact: true });
  const workspace = form.getByLabel("Workspace", { exact: true });
  const token = form.getByLabel("Token", { exact: true });
  const notice = form.locator("#credentialNotice-github");
  const untested = form.getByRole("button", { name: "Save without testing", exact: true });
  const changed =
    "Not saved. The form changed after its test, so it can't be saved unverified. Test and save it again.";
  const lockedNotice = `Not saved. ${LOCKED} You can save it anyway, unverified.`;
  const testing = async () => {
    await form.getByRole("button", { name: "Test and save", exact: true }).click();
    await expect.poll(() => waiting.length).toBe(1);
  };
  await workspace.fill("acme");
  await token.fill("ghp_tested_0001");

  await testing();
  await expect(token).not.toBeEditable();
  await expect(workspace).not.toBeEditable();
  await expect(mode("Token", "Reference")).toBeDisabled();
  await token.focus();
  await page.keyboard.insertText("-typed");
  await mode("Token", "Reference").click({ force: true });
  await expect(mode("Token", "Value")).toHaveAttribute("aria-pressed", "true");
  await expect(token).toHaveValue("ghp_tested_0001");
  await page.evaluate(`{ const input = document.getElementById("credential-input-github-1");
    input.value += "-pasted";
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste" })); }`);
  waiting.shift()!(locked);
  await expect(notice).toHaveText(changed);
  await expect(untested).toHaveCount(0);

  await testing();
  await page.evaluate(`document.getElementById("credential-input-github-0").value = "acme-autofilled"`);
  waiting.shift()!(locked);
  await expect(notice).toHaveText(changed);
  await expect(untested).toHaveCount(0);

  await testing();
  waiting.shift()!(locked);
  await expect(notice).toHaveText(lockedNotice);
  await expect(untested).toHaveCount(1);
  await expect(token).toBeEditable();
  await page.evaluate(`document.getElementById("credential-input-github-1").value = "ghp_autofilled_0002"`);
  await untested.click();
  await expect(notice).toHaveText(changed);
  await expect(untested).toHaveCount(0);

  await testing();
  waiting.shift()!(locked);
  await expect(untested).toHaveCount(1);
  await untested.click();
  await expect(notice).toHaveText("Credential saved without a test.");

  expect(sent.filter((r) => r.method === "PUT").map((r) => JSON.parse(r.body!))).toEqual([
    { values: { workspace: "acme", token: "ghp_tested_0001" }, verify: "test" },
    { values: { workspace: "acme", token: "ghp_tested_0001-pasted" }, verify: "test" },
    { values: { workspace: "acme-autofilled", token: "ghp_tested_0001-pasted" }, verify: "test" },
    { values: { workspace: "acme-autofilled", token: "ghp_autofilled_0002" }, verify: "test" },
    { values: { workspace: "acme-autofilled", token: "ghp_autofilled_0002" } },
  ]);
  await noCsp(page);
});

test("a field bound to a removed source opens with no source and never moves to a same-scheme source unasked", async ({
  page,
}) => {
  const card = {
    label: "GitHub login",
    fields: [
      {
        name: "workspace",
        label: "Workspace",
        inputType: "text",
        configured: true,
        updatedAt: VISUAL_NOW,
        binding: { source: "retired", reference: "store://team/github/workspace" },
      },
      {
        name: "org",
        label: "Organization",
        inputType: "text",
        configured: true,
        updatedAt: VISUAL_NOW,
        binding: { source: "team", sourceTitle: "Team store", reference: "store://team/github/org" },
      },
      { name: "token", label: "Token", inputType: "password", configured: true, lastFour: "9f2a" },
    ],
    configured: true,
    removable: true,
    testable: true,
    secretSources: [
      { id: "team", title: "Team store", scheme: "store" },
      { id: "mirror", title: "Mirror store", scheme: "store" },
    ],
  };
  const sent = await install(page, crowdedMaintainer(), ({ method, path }) => {
    if (method === "GET" && path.startsWith("/ui/connectors/github"))
      return withCredential("github", card, { manageSharedAuth: true });
    if (method === "PUT" && path === "/ui/credentials/github") return { json: { saved: true } };
    return undefined;
  });
  await page.goto(VISUAL_ORIGIN + "/connectors/github#auth");
  const form = page.locator("#credential-github");
  await expect(form.locator('[data-credential-binding="retired"]')).toContainText("retired (not configured)");
  await form.getByRole("button", { name: "Replace", exact: true }).click();

  const workspaceSource = form.getByRole("combobox", { name: "Workspace source" });
  await expect(
    form
      .getByRole("group", { name: "How to supply Workspace" })
      .getByRole("button", { name: "Reference", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(workspaceSource).toHaveValue("");
  await expect(workspaceSource.locator("option:checked")).toHaveText("retired (not configured)");
  await expect(form.getByRole("textbox", { name: "Workspace reference" })).toHaveValue("");
  await expect(form.getByRole("combobox", { name: "Organization source" })).toHaveValue("team");
  await form.getByLabel("Token", { exact: true }).fill("ghp_console_value_0003");
  await form.getByRole("textbox", { name: "Workspace reference" }).fill("store://team/github/workspace");
  await form.getByRole("button", { name: "Test and save", exact: true }).click();
  await expect(form.locator("#credentialNotice-github")).toHaveText(
    "Choose a source for every reference before saving.",
  );
  expect(sent.filter((r) => r.method === "PUT")).toEqual([]);

  await workspaceSource.selectOption({ label: "Mirror store" });
  await expect(workspaceSource.locator("option", { hasText: "not configured" })).toHaveCount(0);
  await form.getByRole("textbox", { name: "Workspace reference" }).fill("store://mirror/github/workspace");
  await form.getByRole("button", { name: "Test and save", exact: true }).click();
  await expect(form.locator("#credentialNotice-github")).toHaveText("Credential tested and saved.");

  expect(sent.filter((r) => r.method === "PUT").map((r) => JSON.parse(r.body!))).toEqual([
    {
      values: { token: "ghp_console_value_0003" },
      bindings: {
        workspace: { source: "mirror", reference: "store://mirror/github/workspace" },
        org: { source: "team", reference: "store://team/github/org" },
      },
      verify: "test",
    },
  ]);
  await noCsp(page);
});

test("a single-value shared credential saves a reference, and a personal credential never offers one", async ({
  page,
}) => {
  const shared = { label: "API key", configured: false, testable: false, secretSources: SOURCES };
  const personal = { label: "Notes token", configured: false, testable: false, secretSources: SOURCES };
  const sent = await install(page, crowdedMaintainer(), ({ method, path }) => {
    if (method === "GET" && path.startsWith("/ui/connectors/github"))
      return withCredential("github", shared, { manageSharedAuth: true });
    if (method === "GET" && path.startsWith("/ui/connectors/notes"))
      return withCredential("notes", personal, { connectPersonal: true });
    if (method === "PUT") return { json: { saved: true } };
    return undefined;
  });
  await page.goto(VISUAL_ORIGIN + "/connectors/github#auth");
  const form = page.locator("#credential-github");
  await form.getByRole("button", { name: "Add credential", exact: true }).click();
  await form
    .getByRole("group", { name: "How to supply API key" })
    .getByRole("button", { name: "Reference", exact: true })
    .click();
  await expect(form.getByLabel("API key", { exact: true })).toHaveCount(0);
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await expect(form.locator("#credentialNotice-github")).toHaveText("Enter a reference before saving.");
  await form.getByRole("textbox", { name: "API key reference" }).fill("store://team/github/api");
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await expect(form.locator("#credentialNotice-github")).toHaveText("Credential saved without a test.");

  await page.goto(VISUAL_ORIGIN + "/connectors/notes#auth");
  const notes = page.locator("#credential-notes");
  await notes.getByRole("button", { name: "Add credential", exact: true }).click();
  await expect(notes.getByLabel("Notes token", { exact: true })).toHaveAttribute("type", "password");
  await expect(notes.getByRole("group", { name: /^How to supply/ })).toHaveCount(0);
  await expect(notes.getByRole("button", { name: "Reference", exact: true })).toHaveCount(0);
  await expect(notes.getByRole("combobox")).toHaveCount(0);

  expect(sent.filter((r) => r.method === "PUT").map((r) => JSON.parse(r.body!))).toEqual([
    { binding: { source: "team", reference: "store://team/github/api" } },
  ]);
  await noCsp(page);
});

test("member OAuth controls connect, reconnect and confirm disconnect", async ({ page }) => {
  const contract = structuredClone(OPERATOR_V2_MEMBER) as OperatorUiContractV2;
  const calendar = contract.connectors.find((c) => c.id === "calendar")!;
  calendar.connection = { state: "auth_required", problem: "oauth_required" };
  calendar.manage = { kind: "oauth", actions: ["connect", "disconnect"] };
  const sent = await install(page, contract, ({ method, path }) => {
    if (!path.startsWith("/ui/oauth/")) return undefined;
    return method === "POST" ? { json: { state: "ok" } } : { json: { ok: true } };
  });
  await page.goto(VISUAL_ORIGIN + "/");
  await page.getByRole("button", { name: "Connect Calendar", exact: true }).click();
  await expect(page.locator("#oauthNotice-calendar")).toHaveText("Connected.");
  await page.getByRole("button", { name: "Reconnect Slack", exact: true }).click();
  await page
    .getByRole("group", { name: /^Reconnect Slack\?/ })
    .getByRole("button", { name: "Reconnect", exact: true })
    .click();
  await expect(page.locator("#oauthNotice-slack")).toHaveText("Connected.");
  await page.getByRole("button", { name: "Disconnect Slack", exact: true }).click();
  expect(mutations(sent)).toEqual(["POST /ui/oauth/calendar?mode=continue", "POST /ui/oauth/slack?mode=restart"]);
  await page
    .getByRole("group", { name: /^Disconnect your Slack account\?/ })
    .getByRole("button", { name: "Disconnect", exact: true })
    .click();
  await expect(page.locator("#oauthNotice-slack")).toHaveText("Disconnected.");
  expect(mutations(sent)).toEqual([
    "POST /ui/oauth/calendar?mode=continue",
    "POST /ui/oauth/slack?mode=restart",
    "DELETE /ui/oauth/slack",
  ]);
});

for (const keepsGrant of [false, true]) {
  const question = keepsGrant
    ? "Reconnect Slack? Your current connection keeps working until the new sign-in is accepted."
    : "Reconnect Slack? It stops working until you finish in the new tab.";

  test(`member reconnect explains whether the grant is kept: ${keepsGrant} (#1385)`, async ({ page }) => {
    const contract = structuredClone(OPERATOR_V2_MEMBER);
    const slack = contract.connectors.find((c) => c.id === "slack")!;
    slack.manage = {
      kind: "oauth",
      actions: ["connect", "restart", "disconnect"],
      ...(keepsGrant ? { reconnectKeepsGrant: true as const } : {}),
    };
    await install(page, contract);
    await page.goto(VISUAL_ORIGIN + "/");
    await page.getByRole("button", { name: "Reconnect Slack", exact: true }).click();
    await expect(page.getByRole("group", { name: question, exact: true })).toBeVisible();
    await noCsp(page);
  });

  test(`maintainer reconnect explains whether the grant is kept: ${keepsGrant} (#1385)`, async ({ page }) => {
    const connector = data.connectors.find((c) => c.id === "slack")!;
    const row = {
      ...connector,
      status: "ok" as const,
      oauth: true,
      ...(keepsGrant ? { reconnectKeepsGrant: true as const } : {}),
    };
    await install(page, crowdedMaintainer(), ({ path }) =>
      path.startsWith("/ui/connectors/slack")
        ? { json: { ...row, viewerKey: crowdedMaintainer().you.viewerKey } }
        : undefined,
    );
    await page.goto(VISUAL_ORIGIN + "/connectors/slack#connection");
    await page.locator("#reconnect-slack").click();
    await expect(page.getByRole("group", { name: question, exact: true })).toBeVisible();
    await noCsp(page);
  });
}

test.describe("focus after sign-in and Retry", () => {
  async function atGate(page: Page, contract: OperatorUiContractV2, handle?: Handler) {
    const sent = await install(page, contract, handle, { signedIn: false });
    await page.goto(VISUAL_ORIGIN + "/endpoints");
    await expect(page.locator("#gate")).toBeVisible();
    await page.locator("#token").fill(VISUAL_TOKEN);
    await page.locator("#token").press("Enter");
    return sent;
  }

  test("a bearer denied at the gate focuses the No access heading", async ({ page }) => {
    await atGate(page, crowdedMaintainer(), ({ path }) =>
      path.startsWith("/ui/api/config") ? PRIVATE_404 : undefined,
    );
    await expect(page.locator("#noAccess")).toBeVisible();
    await expect(page.getByRole("heading", { name: "No access", exact: true })).toBeFocused();
  });

  test("a member's bearer sign-in focuses the member heading", async ({ page }) => {
    await atGate(page, memberWithNotes(["save"]));
    await expect(page.getByRole("heading", { name: "Your connections", exact: true })).toBeFocused();
  });

  test("a maintainer's bearer sign-in focuses the requested page's heading", async ({ page }) => {
    await atGate(page, crowdedMaintainer());
    await expect(page.getByRole("heading", { name: "Endpoints", exact: true })).toBeFocused();
  });

  for (const [who, contract, heading] of [
    ["maintainer", crowdedMaintainer, "Endpoints"],
    ["member", () => memberWithNotes(["save"]), "Your connections"],
  ] as const) {
    test(`Retry from role-pending focuses the ${who} page heading that replaces it`, async ({ page }) => {
      let available = false;
      await install(page, contract(), ({ path }) =>
        path.startsWith("/ui/api/config") && !available ? { status: 500, json: { error: "unavailable" } } : undefined,
      );
      await page.goto(VISUAL_ORIGIN + "/endpoints");
      const retry = page.locator("#rolePending").getByRole("button", { name: "Retry", exact: true });
      await expect(retry).toBeVisible();
      available = true;
      await retry.click();
      await expect(page.locator("#rolePending")).toHaveCount(0);
      await expect(page.getByRole("heading", { name: heading, exact: true })).toBeFocused();
    });
  }

  function held() {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    return { pending, release };
  }

  test("a Retry's late data read leaves focus where the operator moved it", async ({ page }) => {
    let available = false;
    let dataRead = false;
    const data = held();
    await install(
      page,
      crowdedMaintainer(),
      async ({ path }) => {
        if (path.startsWith("/ui/api/config") && !available) return { status: 500, json: { error: "unavailable" } };
        if (path === "/ui/data" && available) {
          dataRead = true;
          await data.pending;
        }
        return undefined;
      },
      { clock: "installed" },
    );
    await recordFocus(page);
    await page.goto(VISUAL_ORIGIN + "/endpoints");
    const retry = page.locator("#rolePending").getByRole("button", { name: "Retry", exact: true });
    await expect(retry).toBeVisible();
    available = true;
    await retry.click();
    await expect(page.locator("#rolePending")).toHaveCount(0);
    await expect.poll(() => dataRead).toBe(true);
    await runFocusCallbacks(page);
    const link = page.getByRole("link", { name: "Endpoints", exact: true });
    await link.focus();
    await clearFocusRecord(page);
    const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === "/ui/data");
    data.release();
    await loaded;
    await expect(page.locator("[data-endpoint]")).toHaveCount(4);
    await runFocusCallbacks(page);
    expect(await focusRecord(page)).toEqual([]);
    await expect(link).toBeFocused();
  });

  test("a failed Retry's landing ends with it, so a later return to the tab moves no focus", async ({ page }) => {
    let available = false;
    let dataUp = false;
    let dataReads = 0;
    await install(
      page,
      crowdedMaintainer(),
      ({ path }) => {
        if (path.startsWith("/ui/api/config") && !available) return { status: 500, json: { error: "unavailable" } };
        if (path === "/ui/data" && !dataUp) {
          dataReads++;
          return { status: 500, json: { error: "unavailable" } };
        }
        return undefined;
      },
      { clock: "installed" },
    );
    await recordFocus(page);
    await page.goto(VISUAL_ORIGIN + "/endpoints");
    const retry = page.locator("#rolePending").getByRole("button", { name: "Retry", exact: true });
    await expect(retry).toBeVisible();
    available = true;
    await retry.click();
    await expect.poll(() => dataReads).toBe(1);
    for (const [reads, delay] of [
      [2, 2_000],
      [3, 2_000],
      [4, 4_000],
      [5, 8_000],
    ] as const) {
      await page.clock.fastForward(delay);
      await expect.poll(() => dataReads).toBe(reads);
    }
    await runFocusCallbacks(page);
    await page.mouse.click(2, 400);
    expect(await page.evaluate("document.activeElement === document.body")).toBe(true);
    await leaveTab(page);
    dataUp = true;
    await page.clock.fastForward(120_000);
    await clearFocusRecord(page);
    const returned = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/ui/data" && response.ok(),
    );
    await returnToTab(page);
    await page.clock.fastForward(200);
    await returned;
    await expect(page.locator("[data-endpoint]")).toHaveCount(4);
    await runFocusCallbacks(page);
    expect(await focusRecord(page)).toEqual([]);
    expect(await page.evaluate("document.activeElement === document.body")).toBe(true);
  });

  test("Back as a member requests no page heading, so a saved credential's notice still takes focus", async ({
    page,
  }) => {
    let member = false;
    await install(page, crowdedMaintainer(), ({ method, path }) => {
      if (method === "PUT" && path === "/ui/credentials/notes") return { json: { ok: true } };
      if (!member) return undefined;
      if (path.startsWith("/ui/api/config")) return { json: memberWithNotes(["save"]) };
      if (path === "/ui/data" || path.startsWith("/ui/connectors/")) return PRIVATE_404;
      return undefined;
    });
    await page.goto(VISUAL_ORIGIN + "/endpoints");
    await expect(page.getByRole("heading", { name: "Endpoints", exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await expect(page.locator("#settingsHeading")).toBeFocused();
    await page.getByRole("button", { name: "Account", exact: true }).click();
    await page.getByRole("button", { name: "Change token" }).click();
    member = true;
    await page.locator("#token").fill(VISUAL_TOKEN);
    await page.locator("#token").press("Enter");
    await expect(page.getByRole("heading", { name: "Your connections", exact: true })).toBeFocused();
    await page.goBack();
    await expect(page).toHaveURL(VISUAL_ORIGIN + "/endpoints");
    await page.getByRole("button", { name: "Add credential Notes", exact: true }).click();
    await page.getByLabel("Workspace", { exact: true }).fill("acme");
    await page.getByLabel("Token", { exact: true }).fill("secret_member_value");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.locator("#credentialNotice-notes")).toBeFocused();
  });

  async function failConnectorsRefresh(page: Page) {
    const server = { down: false, failedReads: 0 };
    await install(
      page,
      crowdedMaintainer(),
      ({ path }) => {
        if (path.startsWith("/ui/api/config") && server.down) {
          server.failedReads++;
          return { status: 500, json: { error: "unavailable" } };
        }
        return undefined;
      },
      { clock: "installed" },
    );
    await recordFocus(page);
    await page.goto(VISUAL_ORIGIN + "/connectors");
    await expect(page.getByRole("heading", { name: "Connectors", exact: true, level: 1 })).toBeVisible();
    const refresh = page.getByRole("button", { name: "Refresh", exact: true });
    await expect(refresh).toBeEnabled();
    server.down = true;
    await refresh.click();
    await expect(page.locator("#recoveryRetry")).toBeFocused();
    await expect(page.locator("#app")).toHaveAttribute("inert", "");
    return server;
  }

  async function recovered(page: Page, server: { down: boolean }) {
    server.down = false;
    const read = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/ui/api/config" && response.ok(),
    );
    await page.clock.fastForward(2_100);
    await read;
    await expect(page.locator("#recoveryBanner")).toHaveCount(0);
    await runFocusCallbacks(page);
  }

  test("a heading request made while the page is inert lands when automatic recovery succeeds", async ({ page }) => {
    const server = await failConnectorsRefresh(page);
    await page.getByRole("link", { name: "Endpoints", exact: true }).click();
    await expect(page.locator("#endpointsHeading")).toBeVisible();
    await runFocusCallbacks(page);
    await recovered(page, server);
    await expect(page.locator("#endpointsHeading")).toBeFocused();
  });

  test("a heading request the recovering page could not take never moves focus the operator has since moved", async ({
    page,
  }) => {
    const server = await failConnectorsRefresh(page);
    await page.getByRole("link", { name: "Endpoints", exact: true }).click();
    await expect(page.locator("#endpointsHeading")).toBeVisible();
    await runFocusCallbacks(page);
    const appearance = page.getByRole("button", { name: "Appearance", exact: true });
    await appearance.focus();
    await clearFocusRecord(page);
    await recovered(page, server);
    expect(await focusRecord(page)).toEqual([]);
    await expect(appearance).toBeFocused();
    expect(server.failedReads).toBeGreaterThan(0);
  });

  test("a focus move before the inert page defers its heading request drops that request", async ({ page }) => {
    const server = await failConnectorsRefresh(page);
    await runFocusCallbacks(page);
    await page.clock.pauseAt(((await page.evaluate("Date.now()")) as number) + 1_000);
    await page.getByRole("link", { name: "Endpoints", exact: true }).dispatchEvent("click");
    await expect(page.locator("#endpointsHeading")).toBeVisible();
    const appearance = page.getByRole("button", { name: "Appearance", exact: true });
    await appearance.focus();
    await page.clock.resume();
    await runFocusCallbacks(page);
    await page.evaluate("document.activeElement?.blur()");
    await clearFocusRecord(page);
    await recovered(page, server);
    expect(await focusRecord(page)).toEqual([]);
    expect(await page.evaluate("document.activeElement === document.body")).toBe(true);
  });

  test("a pointer press on blank space drops a deferred heading request, and exhausted recovery keeps it dropped", async ({
    page,
  }) => {
    const server = await failConnectorsRefresh(page);
    await page.getByRole("link", { name: "Endpoints", exact: true }).click();
    await expect(page.locator("#endpointsHeading")).toBeVisible();
    await runFocusCallbacks(page);
    await page.mouse.click(2, 400);
    expect(await page.evaluate("document.activeElement === document.body")).toBe(true);
    for (const delay of [2_000, 2_000, 4_000, 8_000]) {
      const before = server.failedReads;
      await page.clock.fastForward(delay + 20);
      await expect.poll(() => server.failedReads).toBeGreaterThan(before);
    }
    await runFocusCallbacks(page);
    await leaveTab(page);
    await page.clock.fastForward(120_000);
    server.down = false;
    await clearFocusRecord(page);
    const returned = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/ui/api/config" && response.ok(),
    );
    await returnToTab(page);
    await page.clock.fastForward(200);
    await returned;
    await expect(page.locator("#recoveryBanner")).toHaveCount(0);
    await runFocusCallbacks(page);
    expect(await focusRecord(page)).toEqual([]);
    expect(await page.evaluate("document.activeElement === document.body")).toBe(true);
  });

  test("a Retry whose admission outlasts the read deadline still focuses the page that replaces pending", async ({
    page,
  }) => {
    let available = false;
    let contractRead = false;
    const contract = held();
    await install(
      page,
      memberWithNotes(["save"]),
      async ({ path }) => {
        if (!path.startsWith("/ui/api/config")) return undefined;
        if (!available) return { status: 500, json: { error: "unavailable" } };
        contractRead = true;
        await contract.pending;
        return undefined;
      },
      { clock: "installed" },
    );
    await page.goto(VISUAL_ORIGIN + "/endpoints");
    const retry = page.locator("#rolePending").getByRole("button", { name: "Retry", exact: true });
    await expect(retry).toBeVisible();
    available = true;
    await retry.click();
    await expect.poll(() => contractRead).toBe(true);
    await page.clock.fastForward(16_000);
    await expect(page.locator("#rolePending")).toBeVisible();
    contract.release();
    await expect(page.locator("#rolePending")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Your connections", exact: true })).toBeFocused();
  });
});
