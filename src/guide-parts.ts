import type { ProviderGuideInput } from "./provider.js";
import type { Connector, ConnectorUsageGuide } from "./types.js";

interface GuideParts {
  heading: string;
  context: ProviderGuideInput["context"];
  body: string;
}

const rendered = new WeakMap<ConnectorUsageGuide, { parts: GuideParts; content: string }>();

const guideText = (heading: string, paragraphs: readonly string[]) => `# ${heading}\n\n${paragraphs.join("\n\n")}`;

export function renderUsageGuide(
  parts: GuideParts,
  options: Pick<ConnectorUsageGuide, "summary" | "required"> = {},
): ConnectorUsageGuide {
  const context = parts.context.map((entry) => (typeof entry === "string" ? entry : Object.freeze({ ...entry })));
  const paragraphs = context.map((entry) =>
    typeof entry === "string" ? entry : (entry.text ?? [entry.account, ...(entry.rule ? [entry.rule] : [])].join(" ")),
  );
  const content = guideText(parts.heading, [...paragraphs, parts.body]);
  const guide = { content, ...options };
  rendered.set(guide, { parts: { ...parts, context }, content });
  return guide;
}

export function carryGuideParts(from: ConnectorUsageGuide | undefined, connector: Connector | undefined): void {
  const known = from && rendered.get(from);
  const to = connector?.usageGuide;
  if (known && typeof to === "object" && to.content === known.content) rendered.set(to, known);
}

export function editGuideBody(guide: ConnectorUsageGuide, edit: (body: string) => string): ConnectorUsageGuide {
  const { content, ...options } = guide;
  const parts = rendered.get(guide)?.parts;
  return parts ? renderUsageGuide({ ...parts, body: edit(parts.body) }, options) : { ...guide, content: edit(content) };
}

export function splitUsageGuide(guide: NonNullable<Connector["usageGuide"]>): {
  common: string;
  context: readonly string[];
} {
  if (typeof guide === "string") return { common: guide, context: [] };
  const known = rendered.get(guide);
  if (known?.content !== guide.content) return { common: guide.content, context: [] };
  const { heading, context, body } = known.parts;
  const rules = context.flatMap((entry) => (typeof entry === "string" ? entry : (entry.rule ?? [])));
  return {
    common: guideText(heading, [...rules, body]),
    context: context.flatMap((entry) => (typeof entry === "string" ? [] : entry.account)),
  };
}
