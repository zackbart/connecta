export const SECRET = "ya29.echoed/delegated+token=value-0123456789";

function base64(value: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(value)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function echoForms(value: string): [name: string, form: string][] {
  const percent = encodeURIComponent(value);
  const encoded = base64(value);
  const escaped = value
    .split("")
    .map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .join("");
  const forms: [string, string][] = [
    ["raw", value],
    ["percent (upper hex)", percent],
    ["percent (lower hex)", percent.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase())],
    ["base64", encoded],
    ["base64url", encoded.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")],
    ["\\u-escaped (lower hex)", escaped],
    ["\\u-escaped (upper hex)", escaped.toUpperCase().replace(/\\U/g, "\\u")],
  ];
  return forms.filter(([, form], index) => forms.findIndex(([, other]) => other === form) === index);
}

export function basicForms(user: string, password: string): [name: string, form: string][] {
  const pair = base64(`${user}:${password}`);
  return [
    ["Basic header", `Basic ${pair}`],
    ["Basic pair base64", pair],
    ["Basic pair base64url", pair.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")],
  ];
}

function decodedViews(text: string): string[] {
  const views = new Set([text]);
  let layer = [text];
  for (let depth = 0; depth < 3 && layer.length; depth++) {
    const next: string[] = [];
    for (const view of layer) {
      const decoded = [
        view.replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt])/g, (_, escape: string) =>
          escape.length > 1 ? String.fromCharCode(parseInt(escape.slice(1), 16)) : escape,
        ),
        view.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))),
      ];
      for (const run of view.match(/[A-Za-z0-9+/_-]{11,}/g) ?? []) {
        for (let offset = 0; offset < 4; offset++) {
          const aligned = run.slice(offset).replace(/-/g, "+").replace(/_/g, "/");
          try {
            const bytes = atob(aligned.slice(0, aligned.length - (aligned.length % 4)));
            decoded.push(bytes, new TextDecoder().decode(Uint8Array.from(bytes, (unit) => unit.charCodeAt(0))));
          } catch {}
        }
      }
      for (const found of decoded) {
        if (views.has(found)) continue;
        views.add(found);
        next.push(found);
      }
    }
    layer = next;
  }
  return [...views];
}

export function leakedRun(text: string, secret: string, units = 8): string | undefined {
  const views = decodedViews(text);
  for (let at = 0; at + units <= secret.length; at++) {
    const run = secret.slice(at, at + units);
    if (views.some((view) => view.includes(run))) return run;
  }
  return undefined;
}
