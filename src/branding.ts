import { PAGE_CSS, PAGE_FONTS, TOKENS_CSS } from "./page-styles.js";
import { htmlSecurityHeaders } from "./html-security.js";
import type { ConnectaBranding, ConnectaTheme, UiAuthConfig } from "./types.js";
/** Connecta's default monochrome "C" mark. */
export const CONNECTA_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <style>
    .fg { fill: #000 }
    @media (prefers-color-scheme: dark) { .fg { fill: #fff } }
  </style>
  <path class="fg" d="M27 9.4A13 13 0 1 0 27 22.6l-4.4-2.5a8 8 0 1 1 0-8.2z"/>
</svg>`;

interface ResolvedTheme {
  accent?: string;
  radius?: string;
  fontFamily?: string;
  monoFamily?: string;
  colorScheme: "system" | "light" | "dark";
}

interface ResolvedBranding {
  productName: string;
  productUrl?: string;
  ownerName?: string;
  ownerUrl?: string;
  description: string;
  /** Browser tab title and page meta name. */
  pageTitle: string;
  /** href for the page's icon link. */
  faviconHref: string;
  /**
   * The configured `theme-color`, or the documented `#ffffff` default.
   * Informational: pages emit a configured value as-is, and without one they
   * follow the scheme (`themeColorMeta`) rather than painting this default.
   */
  themeColor: string;
  /** Only the tokens that survived their gate; the stylesheet owns the rest. */
  theme: ResolvedTheme;
}

const DEFAULT_FAVICON_HREF = "/favicon.svg";
const DEFAULT_PRODUCT_NAME = "Connecta";

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

export function resolveBranding(branding?: ConnectaBranding): ResolvedBranding {
  const productName = trimmedString(branding?.productName) ?? DEFAULT_PRODUCT_NAME;
  const ownerName = trimmedString(branding?.ownerName);
  const productUrl = trimmedString(branding?.productUrl);
  const ownerUrl = trimmedString(branding?.ownerUrl);
  const faviconHref = trimmedString(branding?.favicon?.href);
  return {
    productName,
    ...(productUrl && isSafeHttpUrl(productUrl) ? { productUrl } : {}),
    ...(ownerName ? { ownerName } : {}),
    ...(ownerUrl && isSafeHttpUrl(ownerUrl) ? { ownerUrl } : {}),
    description:
      trimmedString(branding?.description) ??
      `Manage the services this ${productName} instance makes available to agents.`,
    pageTitle: trimmedString(branding?.pageTitle) ?? (ownerName ? `${productName} · ${ownerName}` : productName),
    faviconHref: faviconHref && isSafeIconHref(faviconHref) ? faviconHref : DEFAULT_FAVICON_HREF,
    themeColor: configuredThemeColor(branding) ?? "#ffffff",
    theme: resolveTheme(branding?.theme),
  };
}

const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

const CSS_LENGTH = /^(?:0|[0-9]{1,3}(?:\.[0-9]{1,3})?)(px|rem|em)?$/;

const FONT_NAME = /^(?:"[\p{L}\p{M}\p{N} ._-]+"|'[\p{L}\p{M}\p{N} ._-]+'|\p{L}[\p{L}\p{M}\p{N} ._-]*)$/u;

function isFontStack(value: string): boolean {
  if (value.length > 200) return false;
  const names = value.split(",");
  return names.length <= 12 && names.every((name) => FONT_NAME.test(name.trim()));
}

const COLOR_SCHEMES = ["system", "light", "dark"] as const;

function resolveTheme(theme?: ConnectaTheme): ResolvedTheme {
  const accent = trimmedString(theme?.accent);
  const fontFamily = trimmedString(theme?.fontFamily);
  const monoFamily = trimmedString(theme?.monoFamily);
  const scheme = trimmedString(theme?.colorScheme);
  const radius = radiusLength(theme?.radius);
  return {
    ...(accent && HEX_COLOR.test(accent) ? { accent } : {}),
    ...(radius !== undefined ? { radius } : {}),
    ...(fontFamily && isFontStack(fontFamily) ? { fontFamily } : {}),
    ...(monoFamily && isFontStack(monoFamily) ? { monoFamily } : {}),
    colorScheme: COLOR_SCHEMES.includes(scheme as (typeof COLOR_SCHEMES)[number])
      ? (scheme as ResolvedTheme["colorScheme"])
      : "system",
  };
}

function radiusLength(radius: unknown): string | undefined {
  if (typeof radius === "number") {
    return Number.isFinite(radius) && radius >= 0 && radius <= 999 ? `${radius}px` : undefined;
  }
  const value = trimmedString(radius);
  if (!value || !CSS_LENGTH.test(value)) return undefined;
  return /[a-z]$/i.test(value) || value === "0" ? value : `${value}px`;
}

/**
 * Names of the theme tokens the operator set that failed their gate. Same
 * contract as `droppedBrandingUrls`: rendering falls back silently, so this is
 * the only place an operator learns their value never reached the page.
 */
export function droppedThemeTokens(theme?: ConnectaTheme): string[] {
  if (!theme) return [];
  const resolved = resolveTheme(theme);
  const dropped: string[] = [];
  if (isSetValue(theme.accent) && !resolved.accent) dropped.push("accent");
  if (isSetValue(theme.radius) && resolved.radius === undefined) {
    dropped.push("radius");
  }
  if (isSetValue(theme.fontFamily) && !resolved.fontFamily) {
    dropped.push("fontFamily");
  }
  if (isSetValue(theme.monoFamily) && !resolved.monoFamily) {
    dropped.push("monoFamily");
  }
  if (isSetValue(theme.colorScheme) && trimmedString(theme.colorScheme) !== resolved.colorScheme) {
    dropped.push("colorScheme");
  }
  return dropped.map((token) => `theme.${token}`);
}

function rgbOf(hex: string): [number, number, number] {
  const digits = hex.slice(1);
  const short = digits.length <= 4;
  const pairs = [0, 1, 2].map((i) => (short ? digits[i]!.repeat(2) : digits.slice(i * 2, i * 2 + 2)));
  return pairs.map((pair) => parseInt(pair, 16)) as [number, number, number];
}

function luminance([r, g, b]: [number, number, number]): number {
  const channel = (value: number) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(a: [number, number, number], b: [number, number, number]): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const hexOf = (rgb: number[]) => `#${rgb.map((c) => Math.round(c).toString(16).padStart(2, "0")).join("")}`;

const DARK_TEXT_GROUND: [number, number, number] = [0x24, 0x22, 0x1e];

function accentTokens(accent: string): { onAccent: string; darkText: string } {
  const rgb = rgbOf(accent);
  const ink: [number, number, number] = [0x0f, 0x0e, 0x1f];
  const onAccent = contrast(rgb, [255, 255, 255]) >= contrast(rgb, ink) ? "#ffffff" : hexOf(ink);
  let darkText = hexOf(rgb.map((c) => c * 0.8 + 255 * 0.2));
  for (let share = 0.8; share >= 0; share -= 0.05) {
    const mixed = rgb.map((c) => c * share + 255 * (1 - share)) as [number, number, number];
    darkText = hexOf(mixed);
    if (contrast(mixed, DARK_TEXT_GROUND) >= 4.5) break;
  }
  return { onAccent, darkText };
}

function themeCss(theme: ResolvedTheme): string {
  const derived = theme.accent ? accentTokens(theme.accent) : undefined;
  const declarations = [
    theme.accent ? `--accent:${theme.accent}` : "",
    derived ? `--custom-on-accent:${derived.onAccent};--custom-accent-text:${derived.darkText}` : "",
    theme.radius !== undefined ? `--radius:${theme.radius}` : "",
    theme.fontFamily ? `--sans:${theme.fontFamily}` : "",
    theme.monoFamily ? `--mono:${theme.monoFamily}` : "",
  ].filter(Boolean);
  return declarations.length ? `:root{${declarations.join(";")}}` : "";
}

function schemeAttribute(theme: ResolvedTheme): string {
  return theme.colorScheme === "system" ? "" : ` data-scheme="${theme.colorScheme}"`;
}

/** Text or attribute value, escaped for any position in an HTML document. */
export function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const SURFACE = { light: "#f6f4ef", dark: "#12110f" } as const;

function configuredThemeColor(branding: ConnectaBranding | undefined): string | undefined {
  return trimmedString(branding?.themeColor);
}

function themeColorMeta(branding: ConnectaBranding | undefined, theme: ResolvedTheme): string {
  const configured = configuredThemeColor(branding);
  if (configured) return `<meta name="theme-color" content="${escapeHtml(configured)}">`;
  if (theme.colorScheme !== "system") {
    return `<meta name="theme-color" content="${SURFACE[theme.colorScheme]}">`;
  }
  return (
    `<meta name="theme-color" content="${SURFACE.light}" media="(prefers-color-scheme: light)">\n` +
    `<meta name="theme-color" content="${SURFACE.dark}" media="(prefers-color-scheme: dark)">`
  );
}

export interface PageLayout {
  /** The complete `<title>`. */
  title: string;
  /** The SPA puts the masthead in its sidebar. */
  operatorShell?: boolean;
  /** Whether the operator UI is mounted, and so serves `/favicon.*` and `/`. */
  uiMounted: boolean;
  /**
   * The origin that serves `/favicon.*`, for a page that may be rendered on
   * another host: root-relative icon hrefs resolve against it. Omitted, they stay root-relative.
   */
  iconOrigin?: string | undefined;
  /** Markup after the masthead: the page's `<main>`. */
  body: string;
  /**
   * The page's stylesheet before the theme block. Defaults to the shared
   * tokens and primitives; the operator shell passes its own bundle, which
   * already imports both.
   */
  styles?: string;
  /** Page-specific rules appended to `styles`, still before the theme. */
  extraStyles?: string;
  /** Additional head markup, emitted verbatim (the Clerk loader). */
  head?: string;
  /** Emitted verbatim at the masthead's end (the operator nav mount). */
  mastheadEnd?: string;
  /** A skip link to this element id, for pages with navigation to skip. */
  skipTo?: { id: string; label: string };
  /** Markup after the body content, emitted verbatim (the operator script). */
  tail?: string;
}

/**
 * The one page layout every server-rendered page shares: the operator shell,
 * the OAuth callback, and browser-facing 404s. Doctype and meta, the favicon a
 * deployment actually serves, the resolved scheme, the token stylesheet with
 * the theme block after it, and the masthead.
 *
 * `/favicon.svg` and `/favicon.ico` are operator UI routes. Without the UI they
 * are 404s, so the default links are left out rather than pointing at nothing
 * (a browser then asks for `/favicon.ico` on its own and gets the same 404). A
 * configured `favicon.href` is the operator's own icon and is linked either way.
 *
 * Every interpolated branding value is escaped here; `body`, `head`,
 * `mastheadEnd`, and `tail` are the caller's markup and are not.
 */
export function renderPage(branding: ConnectaBranding | undefined, layout: PageLayout): string {
  const brand = resolveBranding(branding);
  const label = (className: string, text: string, href?: string) =>
    href
      ? `<a class="${className} navlink" href="${escapeHtml(href)}">${escapeHtml(text)}</a>`
      : `<span class="${className}">${escapeHtml(text)}</span>`;
  const owner = brand.ownerName
    ? label("brand", brand.ownerName, brand.ownerUrl)
    : label("brand", brand.productName, brand.productUrl);
  const product = brand.ownerName ? label("product", brand.productName, brand.productUrl) : "";
  const customIcon = brand.faviconHref !== DEFAULT_FAVICON_HREF;
  const mark = brandMarkHtml(brandMark(branding, layout.uiMounted));
  const iconHref = (href: string) =>
    layout.iconOrigin && href.startsWith("/") ? new URL(href, layout.iconOrigin).toString() : href;
  const icons = [
    ...(customIcon || layout.uiMounted
      ? [`<link rel="icon" href="${escapeHtml(iconHref(brand.faviconHref))}" type="image/svg+xml">`]
      : []),
    ...(layout.uiMounted ? [`<link rel="shortcut icon" href="${escapeHtml(iconHref("/favicon.ico"))}">`] : []),
  ];
  const skip = layout.skipTo
    ? `<a class="skip-link" href="#${escapeHtml(layout.skipTo.id)}">${escapeHtml(layout.skipTo.label)}</a>\n`
    : "";
  const fonts = layout.uiMounted
    ? PAGE_FONTS.map(
        (font) =>
          `@font-face{font-family:"${font.family}";font-style:normal;font-weight:${font.weight};font-display:swap;src:url("${font.path}") format("woff2")}`,
      ).join("")
    : "";
  const styles = (layout.styles ?? fonts + TOKENS_CSS + PAGE_CSS) + (layout.extraStyles ?? "");
  return `<!doctype html>
<html lang="en"${schemeAttribute(brand.theme)}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${themeColorMeta(branding, brand.theme)}
<meta name="description" content="${escapeHtml(brand.description)}">
${icons.join("\n")}
<title>${escapeHtml(layout.title)}</title>
${layout.head ?? ""}
<style>${styles}${themeCss(brand.theme)}</style>
</head>
<body${layout.operatorShell ? ' class="operator-shell"' : ""}>
${skip}<header class="masthead shell">
  <div class="masthead-inner">
    <div class="mast-nav">
      ${mark}${owner}${product ? `\n      ${product}` : ""}
    </div>${layout.mastheadEnd ? `\n    ${layout.mastheadEnd}` : ""}
  </div>
</header>
${layout.body}${layout.tail ? `\n${layout.tail}` : ""}
</body>
</html>`;
}

/**
 * The mark beside the brand name. Connecta's drawn "C" belongs to an
 * unbranded deployment only; a deployment that serves its own SVG favicon
 * shows that; any other branding shows its name alone.
 */
export type BrandMark = "connecta" | "favicon" | "none";

export function brandMark(branding: ConnectaBranding | undefined, uiMounted: boolean): BrandMark {
  if (uiMounted && trimmedString(branding?.favicon?.svg)) return "favicon";
  const brand = resolveBranding(branding);
  const unbranded =
    brand.productName === DEFAULT_PRODUCT_NAME &&
    !brand.ownerName &&
    brand.faviconHref === DEFAULT_FAVICON_HREF &&
    !branding?.favicon?.svg;
  return unbranded ? "connecta" : "none";
}

function brandMarkHtml(mark: BrandMark): string {
  if (mark === "connecta") return '<span class="brand-mark" aria-hidden="true"></span>';
  if (mark === "favicon") return `<img class="brand-mark" src="${DEFAULT_FAVICON_HREF}" alt="">`;
  return "";
}

/**
 * Status marks for one-message pages. Decorative: the label and heading beside
 * each carry the meaning, so the shape repeats it and color is never alone.
 */
export const STATUS_ICONS = {
  ok: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 10.5l3.2 3.2L15 6.8"/></svg>',
  problem:
    '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M10 5.5v5.5"/><path d="M10 14.6v.1"/></svg>',
  declined:
    '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 10h8"/></svg>',
  missing:
    '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="9" cy="9" r="4.5"/><path d="M12.4 12.4L16 16"/></svg>',
} as const;

function wantsHtml(request: Request): boolean {
  return /\btext\/html\b/i.test(request.headers.get("Accept") ?? "");
}

/**
 * The 404 a browser gets for a path nothing serves, and everyone else's plain
 * `Not Found`. The body is built from deployment configuration alone and names
 * no path, so every unserved path answers with the same bytes for the same `Accept`: a 404 must not tell one
 * route from another. The home link appears only when the operator UI is
 * mounted to land on, and points at the configured public origin.
 */
export function notFoundResponse(
  request: Request,
  opts: {
    ui?: { readonly branding?: ConnectaBranding | undefined } | undefined;
    publicUrl?: string | undefined;
  },
): Response {
  if (!wantsHtml(request)) {
    return new Response("Not Found", { status: 404, headers: { Vary: "Accept" } });
  }
  const brand = resolveBranding(opts.ui?.branding);
  const uiMounted = Boolean(opts.ui);
  const homeHref = opts.publicUrl ? new URL("/", opts.publicUrl).toString() : "/";
  const home = uiMounted
    ? `<div class="status-actions"><a class="btn" href="${escapeHtml(homeHref)}">Go to ${escapeHtml(brand.productName)}</a></div>`
    : "";
  const body = `<main class="page shell">
  <section class="status-page" data-not-found>
    <div class="status-head">
      <span class="status-mark" aria-hidden="true">${STATUS_ICONS.missing}</span>
      <p class="status-label">404</p>
    </div>
    <h1>Page not found</h1>
    <p class="status-copy">Nothing is here. Check the link, or ask whoever runs ${escapeHtml(brand.productName)}.</p>
    ${home}
  </section>
</main>`;
  return new Response(
    renderPage(opts.ui?.branding, {
      title: `Page not found · ${brand.pageTitle}`,
      uiMounted,
      iconOrigin: opts.publicUrl,
      body,
    }),
    {
      status: 404,
      headers: htmlSecurityHeaders({ "Content-Type": "text/html; charset=utf-8", Vary: "Accept" }),
    },
  );
}

function isSetValue(value: unknown): boolean {
  return typeof value === "string" ? trimmedString(value) !== undefined : value !== undefined && value !== null;
}

/**
 * Names of the branding URLs the operator set that failed their gate and were
 * replaced by a default. Lives beside the gates so the startup warning cannot
 * drift from them, and takes `unknown` fields for the same reason
 * `resolveBranding` does — a warning helper must never throw.
 */
export function droppedBrandingUrls(branding?: ConnectaBranding): string[] {
  if (!branding) return [];
  const resolved = resolveBranding(branding);
  const faviconHref = branding.favicon?.href;
  return [
    ...(isSetValue(branding.productUrl) && !resolved.productUrl ? ["productUrl"] : []),
    ...(isSetValue(branding.ownerUrl) && !resolved.ownerUrl ? ["ownerUrl"] : []),
    ...(isSetValue(faviconHref) && trimmedString(faviconHref) !== resolved.faviconHref ? ["favicon.href"] : []),
  ];
}

function safeUrl(url: unknown, schemes: string[]): boolean {
  if (typeof url !== "string") return false;
  try {
    return schemes.includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

export function isSafeHttpUrl(url: unknown): boolean {
  return safeUrl(url, ["http:", "https:"]);
}

const SAME_ORIGIN_PROBE = "https://connecta.invalid";

const URL_STRIPPED_CHARS = /[\t\n\r]/g;

/**
 * True for values allowed in the page's `<link rel="icon" href>`: an absolute
 * `http(s)` URL (an icon the operator hosts elsewhere) or a path rooted at this
 * origin. The relative carve-out is deliberate rather than accidental — the
 * default href is the relative `/favicon.svg`, which `isSafeHttpUrl` alone would
 * reject — and it is kept narrow on both ends.
 *
 * Root-relative only, because operator and OAuth callback pages sit at
 * different depths and a document-relative path would resolve differently.
 *
 * "Root-relative" is enforced structurally: exactly one leading `/` followed by
 * a character that is neither `/` nor `\`. Both of those would make the value an
 * authority (`//host`, and `/\host` because the URL parser folds `\` to `/` in
 * special schemes), pointing at an origin this server does not control. The test
 * runs on a copy with tab/newline/CR removed, since the parser strips those
 * anywhere and `/\t/host` would otherwise slip through as single-slash. The
 * origin comparison that follows is defense in depth, not the authority check —
 * on its own it would accept an authority that happened to equal the probe host.
 */
export function isSafeIconHref(href: unknown): boolean {
  if (typeof href !== "string") return false;
  if (isSafeHttpUrl(href)) return true;
  if (!/^\/(?![/\\])/.test(href.replace(URL_STRIPPED_CHARS, ""))) return false;
  try {
    return new URL(href, SAME_ORIGIN_PROBE).origin === SAME_ORIGIN_PROBE;
  } catch {
    return false;
  }
}

/** Absolute HTTPS gate for the `UiAuthConfig` URL fields documented in types.ts. */
export function isSafeHttpsUrl(url: unknown): boolean {
  return safeUrl(url, ["https:"]);
}

/**
 * Names of the `uiAuth` URLs an inbound-auth provider supplied that failed their
 * gate. Lives beside the gate for the same reason `droppedBrandingUrls` does: the
 * startup warning cannot then drift from what rendering actually drops. Every
 * field is read defensively rather than trusted, because a custom `InboundAuth`
 * is untyped at a JS call site — `isSafeHttpsUrl` takes `unknown`, and a
 * `uiAuth` that is not the clerk shape is reported as nothing to warn about.
 *
 * `frontendApiUrl` is required, so anything that fails its gate is a drop.
 * `signInUrl` and `signUpUrl` are optional, so only a value the operator
 * *supplied* and the gate then rejected is worth a warning — an unset field
 * took no default away from anyone. `isSetValue` decides that, the same way
 * and for the same reasons it decides it for the branding URLs: a warning that
 * fires for one and not the other would be reporting on the field rather than
 * on the operator's intent. Rendering is not consulted for this: it drops on
 * the gate alone, and a blank string fails that gate too — it is simply not
 * *reported*, because a blank is indistinguishable from leaving the field
 * alone.
 */
export function droppedUiAuthUrls(uiAuth?: UiAuthConfig): string[] {
  if (!uiAuth || uiAuth.kind !== "clerk") return [];
  return [
    ...(isSafeHttpsUrl(uiAuth.frontendApiUrl) ? [] : ["uiAuth.frontendApiUrl"]),
    ...(isSetValue(uiAuth.signInUrl) && !isSafeHttpsUrl(uiAuth.signInUrl) ? ["uiAuth.signInUrl"] : []),
    ...(isSetValue(uiAuth.signUpUrl) && !isSafeHttpsUrl(uiAuth.signUpUrl) ? ["uiAuth.signUpUrl"] : []),
  ];
}
