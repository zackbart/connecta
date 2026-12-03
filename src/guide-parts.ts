import type { Connector, ConnectorUsageGuide } from "./types.js";

interface GuideParts {
  heading: string;
  context: readonly string[];
  body: string;
}

const rendered = new WeakMap<ConnectorUsageGuide, { parts: GuideParts; content: string }>();

const guideText = ({ heading, context, body }: GuideParts) => `# ${heading}\n\n${[...context, body].join("\n\n")}`;

export function renderUsageGuide(
  parts: GuideParts,
  options: Pick<ConnectorUsageGuide, "summary" | "required"> = {},
): ConnectorUsageGuide {
  const content = guideText(parts);
  const guide = { content, ...options };
  rendered.set(guide, { parts: { ...parts, context: [...parts.context] }, content });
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
  return known?.content === guide.content
    ? { common: guideText({ ...known.parts, context: [] }), context: known.parts.context }
    : { common: guide.content, context: [] };
}
