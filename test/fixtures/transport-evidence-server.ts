import { createServer } from "node:http";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    evidenceHttpServer: string;
    unreachableHttpOrigin: string;
    unreachableHttpCode: "ECONNREFUSED" | "EADDRNOTAVAIL";
  }
}

interface Exchange {
  method: string;
  bytes: number;
}

export default async function setup(project: TestProject) {
  const unreachable = "http://127.0.0.1:0";
  if (new URL(unreachable).port !== "0")
    throw new Error("Keep the unreachable origin on port zero: listen(0) never allocates it, so no fixture can reuse it.");
  const unreachableCode = await fetch(unreachable).then(
    () => {
      throw new Error("The transport fixture's unreachable origin answered.");
    },
    (error: unknown) => {
      const code = (error as { cause?: { code?: string } } | undefined)?.cause?.code;
      if (code !== "ECONNREFUSED" && code !== "EADDRNOTAVAIL") throw error;
      return code;
    },
  );
  const exchanges = new Map<string, Exchange[]>();
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://localhost");
    const [, id, route, code] = url.pathname.split("/");
    if (!id) {
      response.writeHead(404).end();
      return;
    }
    if (route === "exchanges") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(exchanges.get(id) ?? []));
      return;
    }
    const exchange: Exchange = { method: request.method ?? "", bytes: 0 };
    exchanges.set(id, [...(exchanges.get(id) ?? []), exchange]);
    request.on("data", (chunk: Buffer) => {
      exchange.bytes += chunk.byteLength;
    });
    request.on("error", () => response.destroy());
    request.on("aborted", () => response.destroy());
    request.on("end", () => {
      if (route === "reset") response.destroy();
      else if (route === "status")
        response
          .writeHead(Number(code), { "content-type": "application/json" })
          .end(url.searchParams.get("body") ?? "{}");
      else if (route !== "hold") response.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Transport evidence fixture has no TCP address.");
  project.provide("evidenceHttpServer", `http://127.0.0.1:${address.port}`);
  project.provide("unreachableHttpOrigin", unreachable);
  project.provide("unreachableHttpCode", unreachableCode);
  return async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  };
}
