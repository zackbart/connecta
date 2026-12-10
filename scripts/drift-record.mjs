import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { hashedEvidence } from "./drift-validate.mjs";
export const STALE_AFTER_DAYS = 180;

function digest(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export async function generatedBlock({ directory, kit }) {
  const evidence = {};
  const files = await readdir(join(directory, "evidence")).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  for (const name of hashedEvidence(files.map((name) => `evidence/${name}`))) {
    try {
      evidence[name] = digest(await readFile(join(directory, "evidence", name)));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return {
    operations: [...new Set(kit?.operations ?? [])].sort(),
    evidence,
  };
}

export function serializeDrift(record) {
  const { version, provider, generated, ...rest } = record;
  return `${JSON.stringify({ version, provider, generated, ...rest }, null, 2)}\n`;
}
