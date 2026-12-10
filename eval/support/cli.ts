export interface Usage {
  command: string;
  summary: string;
  /** Keyed by `name` or `name <value>`. */
  options: Record<string, string>;
}

export const INJECTION_OPTIONS = {
  "latency-ms <n>": "delay every fake vendor response by n ms (0-60000)",
  "hung-connector": "add connector `stalled`, which never answers",
  "unauthorized-connector": "add connector `revoked`, which answers 401",
  "d1-latency-ms <n>": "delay each D1 round trip by n ms (Worker deployments only)",
};

function render(usage: Usage): string {
  const width = Math.max(...Object.keys(usage.options).map((key) => key.length)) + 2;
  return [
    `Usage: pnpm run ${usage.command} [options]`,
    "",
    usage.summary,
    "",
    ...Object.entries(usage.options).map(([key, text]) => `  --${key.padEnd(width)}${text}`),
    `  --${"help".padEnd(width)}print this help`,
  ].join("\n");
}

/** Parses `--name value` and `--flag`, prints `--help`, and exits 2 on anything it does not know. */
export function cli(argv: string[], usage: Usage): Map<string, string> {
  const known = new Set(Object.keys(usage.options).map((key) => key.split(" ")[0]!));
  const args = new Map<string, string>();
  const problems: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--") {
      problems.push("pnpm passes `--` to the script literally; put options straight after the script name.");
    } else if (!arg.startsWith("--")) {
      problems.push(`Unexpected argument ${arg}; options take the form --name value.`);
    } else {
      const next = argv[index + 1];
      const hasValue = next !== undefined && !next.startsWith("--");
      args.set(arg.slice(2), hasValue ? next : "true");
      if (hasValue) index += 1;
    }
  }
  if (args.has("help") && !problems.length) {
    console.log(render(usage));
    process.exit(0);
  }
  for (const name of args.keys()) if (!known.has(name)) problems.push(`Unknown option --${name}.`);
  if (problems.length) {
    console.error(`${problems.join("\n")}\n\n${render(usage)}`);
    process.exit(2);
  }
  return args;
}
