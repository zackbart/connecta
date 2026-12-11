import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const IDENTIFIER = "(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)";
const SEMVER = new RegExp(
  `^(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?(?:\\+[0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*)?$`,
);

export function distTag(version) {
  const match = typeof version === "string" ? SEMVER.exec(version) : null;
  if (!match) throw new Error(`${JSON.stringify(version)} is not a semver version`);
  if (match[1] === undefined) return "latest";
  const [word] = match[1].split(".");
  if (word === "latest") {
    throw new Error(`${version} would publish to latest; a prerelease never moves latest`);
  }
  if (!/^[a-z]+$/.test(word) || /^v*x$/.test(word)) {
    throw new Error(
      `${version} must start its prerelease with a lowercase word that is not a semver range such as x or vx, like rc in 1.0.0-rc.1, which names its npm dist-tag`,
    );
  }
  return word;
}

function main(args) {
  if (args.length === 0 || args.some((arg) => !/^[a-z][a-z-]*=./.test(arg))) {
    throw new Error("Usage: node scripts/npm-dist-tag.mjs <output>=<package-dir>...");
  }
  const lines = args.map((arg) => {
    const [output, dir] = [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)];
    const { name, version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    try {
      return `${output}=${distTag(version)}`;
    } catch (error) {
      throw new Error(`${name}: ${error.message}`, { cause: error });
    }
  });
  process.stdout.write(`${lines.join("\n")}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
