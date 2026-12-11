/** C0, DEL, and C1 cannot occur in a callable downstream tool name. */
export function hasControlCharacters(name: string): boolean {
  for (let index = 0; index < name.length; index++) {
    const code = name.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

const CONTROL_FORMAT_OR_SEPARATOR = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

const unicodeEscapes = (text: string): string =>
  text
    .split("")
    .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .join("");

/** A name as a JSON string for a log line, with every control, format and separator character escaped. */
export function quotedForLogLine(name: string): string {
  return JSON.stringify(name).replace(CONTROL_FORMAT_OR_SEPARATOR, unicodeEscapes);
}

/** `path.key`, or `path["key"]` with the key quoted for a log line when it needs any escape. */
export function keyPath(path: string, key: string): string {
  const quoted = quotedForLogLine(key);
  return quoted === `"${key}"` ? `${path}.${key}` : `${path}[${quoted}]`;
}

/** Refuse static configuration before errors or warnings can render its names. */
export function assertStaticToolNames(tools: readonly { name: string }[], path: string): void {
  for (const [index, tool] of tools.entries()) {
    if (hasControlCharacters(tool.name)) {
      throw new Error(`${path}[${index}].name contains a control character.`);
    }
  }
}
