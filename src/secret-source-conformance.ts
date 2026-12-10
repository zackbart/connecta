import { admitReference, SecretSourceError, secretSourceProblem, type SecretSource } from "./secret-source.js";

/** References a source's own tests supply for {@link checkSecretSource}. */
export interface SecretSourceConformanceCases {
  /** A reference inside the source's allowlist, and the value it holds. */
  resolves: { reference: string; value: string };
  /** A well-formed reference to an entry the store does not hold. */
  missing: string;
  /** Text that is not a reference in this source's syntax. */
  invalid: string;
  /** A well-formed reference outside the source's allowlist. */
  outside?: string;
  /** A reference whose resolution does not settle until its signal aborts. */
  hangs?: string;
}

const ABORT_GRACE_MS = 1_000;

async function settlesAfterAbort(
  source: SecretSource,
  reference: string,
  abortAfterMs: number | "before",
): Promise<"rejected" | "resolved" | "stalled"> {
  const controller = new AbortController();
  if (abortAfterMs === "before") controller.abort();
  const outcome = Promise.resolve()
    .then(() => source.resolve(reference, { signal: controller.signal }))
    .then(
      () => "resolved" as const,
      () => "rejected" as const,
    );
  if (abortAfterMs !== "before") setTimeout(() => controller.abort(), abortAfterMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<"stalled">((resolve) => {
    timer = setTimeout(() => resolve("stalled"), ABORT_GRACE_MS);
  });
  try {
    return await Promise.race([outcome, stalled]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The contract every secret source must pass, independent of any test
 * framework: resolves when it holds, throws an Error naming the first
 * broken rule otherwise. Run it against the source's fake store or CLI.
 */
export async function checkSecretSource(source: SecretSource, cases: SecretSourceConformanceCases): Promise<void> {
  const fail = (rule: string): never => {
    throw new Error(`secret source "${String(source?.id)}" ${rule}`);
  };
  const problem = secretSourceProblem(source);
  if (problem) fail(problem);
  for (const odd of ["", " ", "x".repeat(10_000), `${source.scheme}://`]) {
    let checked;
    try {
      checked = source.check(odd);
    } catch {
      fail("check must never throw");
    }
    if (checked?.ok && odd.trim() === "") fail("check must refuse an empty reference");
  }
  const valid = source.check(cases.resolves.reference);
  if (!valid.ok || typeof valid.vault !== "string" || !valid.vault) fail("check must accept the resolvable reference");
  if (!source.check(cases.missing).ok) fail("check must accept a well-formed reference to a missing entry");
  if (source.check(cases.invalid).ok) fail("check must refuse the invalid reference");
  if (admitReference(source, cases.resolves.reference) !== "ok") fail("allow must admit the resolvable reference");
  if (cases.outside !== undefined && admitReference(source, cases.outside) !== "outside_allowlist") {
    fail("allow must refuse a reference outside it");
  }
  const admitted = cases.resolves.reference;
  const rest = admitted.slice(admitted.indexOf(":"));
  for (const escape of [
    `${admitted}/../outside`,
    `${admitted}/%2e%2e/outside`,
    `${admitted}/..%2foutside`,
    `${admitted}\\..\\outside`,
    `${admitted}?vault=outside`,
    `${admitted}#outside`,
    `${admitted}\u0000`,
    `x${source.scheme}${rest}`,
  ]) {
    if (admitReference(source, escape) === "ok") fail(`allow must refuse ${JSON.stringify(escape)}`);
  }

  const value = await source.resolve(cases.resolves.reference, { signal: new AbortController().signal });
  if (value !== cases.resolves.value) fail("resolve must return the stored value");

  try {
    await source.resolve(cases.missing, { signal: new AbortController().signal });
    fail("resolve must reject a missing entry");
  } catch (error) {
    if (!(error instanceof SecretSourceError) || (error.failure !== "not_found" && error.failure !== "refused")) {
      fail('resolve must reject a missing entry with SecretSourceError "not_found" or "refused"');
    }
  }

  if ((await settlesAfterAbort(source, cases.resolves.reference, "before")) !== "rejected") {
    fail("resolve must reject when its signal has already aborted");
  }
  if (cases.hangs !== undefined && (await settlesAfterAbort(source, cases.hangs, 10)) !== "rejected") {
    fail("resolve must reject promptly when its signal aborts mid-resolution");
  }
}
