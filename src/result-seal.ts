import { Duration, Effect } from "effect";
import { authStorage } from "./auth/native.js";
import { PendingWork, type RequestOwner } from "./runtime/request-scope.js";
import { withDeadlineEffect } from "./runtime/run.js";
import type { SentSecrets } from "./sent-secrets.js";
import { resultKeys } from "./storage/keys.js";
import type { KVStorage } from "./types.js";
import { orAbsent } from "./failure.js";

const pageDecoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false });

export const RESULT_ENVELOPE_V4 = "connecta-result-v4:";
const RESULT_REFUSED_V4 = "connecta-result-refused-v4:";

const SEAL_CONCURRENCY = 8;
const REFUSAL_RESERVE_MS = 1000;

export interface HeldResult {
  readonly id: string;
  readonly binding: string;
  readonly total: number;
  readonly chunkBytes: number;
  readonly cap: number;
  /** Text the downstream put around this JSON. */
  readonly surroundingText?: string;
  /** Base64 of the bytes chunk 0 carries; only this ledger holds them until sealing. */
  readonly first: string;
  /** How many chunks exist, chunk 0 included. */
  readonly chunks: number;
  /** The set's revision taken before these bytes were checked. */
  readonly passed: number;
  /** Binary went into this JSON. Redaction checks such bytes only while they are binary, so a
   * later check of the stored text cannot, and an entry the set grew past is refused unread. */
  readonly binary: boolean;
  readonly format: "json" | "text";
  readonly write: boolean;
  readonly expiresAtMs: number;
}

const headerEncoder = new TextEncoder();

/** The optional envelope header field for text a downstream put around the stored JSON. */
export const surroundingField = (text: string | undefined) =>
  text === undefined ? "" : `~${btoa(String.fromCharCode(...headerEncoder.encode(text)))}:`;

const envelope = (entry: HeldResult) =>
  `${RESULT_ENVELOPE_V4}${entry.binding}:${entry.total}:${entry.chunkBytes}:${entry.cap}:${surroundingField(entry.surroundingText)}${entry.first}`;

/** One run's unsealed results. It lives and dies with the run's request (INV-7). */
export class HeldResults {
  private readonly entries = new Map<string, HeldResult>();
  private readonly hostCalls = new PendingWork();
  private closed = false;
  constructor(
    readonly secrets: SentSecrets,
    private readonly request: Pick<RequestOwner, "credentialReads" | "teardown">,
  ) {}

  /** False once sealing began: a late entry would never become readable, and a late host call never starts. */
  accepts(): boolean {
    return !this.closed;
  }
  add(entry: HeldResult): boolean {
    if (this.closed) return false;
    this.entries.set(entry.id, entry);
    return true;
  }
  /** Forget an entry whose stash is being given back, so sealing never writes its header.
   * False once sealing began, when the entry is no longer this ledger's to give up. */
  discard(id: string): boolean {
    return !this.closed && this.entries.delete(id);
  }
  /** Chunk 0 as storage will hold it, for paging inside the run that stashed it. */
  stored(id: string): string | undefined {
    const entry = this.entries.get(id);
    return entry && envelope(entry);
  }
  /** A guest host call; sealing waits for it to settle. */
  track(work: Promise<unknown>): void {
    const done = this.hostCalls.begin();
    void work.then(done, done);
  }
  /** Stop accepting work and hand over what the run retained. */
  close(): HeldResult[] {
    this.closed = true;
    const entries = [...this.entries.values()];
    this.entries.clear();
    return entries;
  }
  /** Succeeds once the run's guest host calls and its request's credential reads have settled.
   * It does not wait for connector scope teardown. */
  readonly settled = quiet(() => [this.hostCalls, this.request.credentialReads]);
  /** Succeeds once host calls, credential reads and connector scope teardown have all settled, the
   * run's own and those of requests nested in it. Teardown is counted only until its bound. */
  readonly drained = quiet(() => [this.hostCalls, this.request.credentialReads, this.request.teardown]);
  /** True once a connector scope teardown of the run's request, or of one nested in it, outlasted its bound. */
  get teardownLapsed(): boolean {
    return this.request.teardown.lapsed;
  }
}

function quiet(work: () => readonly PendingWork[]): Effect.Effect<void> {
  return Effect.suspend(() => Effect.forEach(work(), (pending) => pending.idle, { discard: true })).pipe(
    Effect.repeat({ until: () => work().every((pending) => !pending.pending) }),
    Effect.asVoid,
  );
}

function bytesOf(encoded: readonly string[], total: number): Uint8Array {
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const part of encoded) {
    const binary = atob(part);
    for (let index = 0; index < binary.length; index++) bytes[at++] = binary.charCodeAt(index);
  }
  return bytes;
}

function passesStashChecks(secrets: SentSecrets, text: string, format: "json" | "text"): boolean {
  if (format === "json") {
    if (orAbsent(() => secrets.changes(JSON.parse(text)))) return false;
  }
  return secrets.text(text) === text;
}

export interface SealOutcome {
  /** Results not published to later runs, and whether any of them is a write's output. */
  readonly refused: number;
  readonly refusedWrite: boolean;
  readonly published: ReadonlySet<string>;
}

const SEALED: SealOutcome = { refused: 0, refusedWrite: false, published: new Set() };

/**
 * Publish what can be published. Never fails. Nothing is published until {@link HeldResults.drained}.
 * Work still pending at the deadline, or a teardown that outlasted its bound, leaves every entry
 * unpublished, which is the refusal. The set's revision is taken then and an entry is written only
 * while it holds. If the set grows before sealing ends every entry is refused, and a marker is
 * attempted by the deadline over each header already written, even when the caller cancels. Such a
 * header stays readable until its marker is stored, and stays so if the marker fails. Growth after
 * sealing ends, from work it does not wait for, withdraws nothing. For an entry never written a
 * marker only improves what a later page is told.
 */
export function sealHeldResults(
  held: HeldResults,
  storage: KVStorage,
  /** The absolute time the run's response must be on its way. */
  answerBy: number,
  signal?: AbortSignal,
): Effect.Effect<SealOutcome> {
  return Effect.suspend(() => {
    const secrets = held.secrets;
    const entries = held.close();
    if (entries.length === 0) return Effect.succeed(SEALED);
    const published = new Set<HeldResult>();
    const written = new Set<HeldResult>();
    const key = (entry: HeldResult, index: number) => resultKeys.chunk(entry.id, index);

    const passes = (entry: HeldResult) =>
      Effect.gen(function* () {
        const { surroundingText } = entry;
        if (surroundingText !== undefined && !passesStashChecks(secrets, surroundingText, "text")) return false;
        const parts = [entry.first];
        for (let index = 1; index < entry.chunks; index++) {
          const chunk = yield* authStorage<string | null>(storage, "get", [key(entry, index)]);
          if (chunk === null) return false;
          parts.push(chunk);
        }
        const text = pageDecoder.decode(bytesOf(parts, entry.total));
        return passesStashChecks(secrets, text, entry.format);
      });

    let stable: number | undefined;
    const seal = Effect.gen(function* () {
      yield* held.drained;
      if (held.teardownLapsed) return;
      stable = secrets.revision;
      yield* Effect.forEach(
        entries,
        (entry) =>
          Effect.gen(function* () {
            if (entry.passed !== stable && (entry.binary || !(yield* passes(entry)))) return;
            if (secrets.revision !== stable) return;
            written.add(entry);
            yield* authStorage(storage, "set", [key(entry, 0), envelope(entry), { expiresAtMs: entry.expiresAtMs }]);
            published.add(entry);
          }).pipe(Effect.ignore),
        { concurrency: SEAL_CONCURRENCY, discard: true },
      );
    });

    const refuse = (entry: HeldResult) =>
      Effect.gen(function* () {
        yield* authStorage(storage, "set", [
          key(entry, 0),
          `${RESULT_REFUSED_V4}${entry.binding}:`,
          { expiresAtMs: entry.expiresAtMs },
        ]);
        for (let index = 1; index < entry.chunks; index++) {
          yield* authStorage(storage, "delete", [key(entry, index)]);
        }
      }).pipe(Effect.ignore);

    const remainingMs = Math.max(1, answerBy - Date.now());
    const reserveMs = Math.min(REFUSAL_RESERVE_MS, Math.floor(remainingMs / 4));
    return withDeadlineEffect(() => seal, {
      timeoutMs: Math.max(1, remainingMs - reserveMs),
      ...(signal ? { signal } : {}),
      timeoutError: new Error("Sealing ran out of time."),
    }).pipe(
      Effect.ignore,
      Effect.flatMap(() => {
        if (secrets.revision !== stable || held.teardownLapsed) published.clear();
        const refused = entries.filter((entry) => !published.has(entry));
        const outcome: SealOutcome = {
          refused: refused.length,
          refusedWrite: refused.some((entry) => entry.write),
          published: new Set([...published].map((entry) => entry.id)),
        };
        const withdrawn = signal?.aborted ? refused.filter((entry) => written.has(entry)) : refused;
        if (withdrawn.length === 0) return Effect.succeed(outcome);
        return Effect.forEach(withdrawn, refuse, { concurrency: SEAL_CONCURRENCY, discard: true }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(Math.max(1, answerBy - Date.now())),
            orElse: () => Effect.void,
          }),
          Effect.as(outcome),
        );
      }),
    );
  });
}
