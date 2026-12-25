import { activityEventVisible } from "./activity-disclosure.js";
import { Effect } from "effect";
import {
  activityBehaviorFacts,
  activityPackageVersion,
  activityClientFact,
  InvalidActivityCursorError,
  type ActivityActor,
  type ActivityPage,
  type ActivityReadPage,
} from "../activity.js";
import { getNativeActivity } from "../runtime/native-storage.js";
import { failureRecord, logFailure } from "../operator-record.js";
import type { InboundAuth } from "../types.js";
import { actorKey, resolveActorLabels } from "./actor-labels.js";
import { authorized, refuse, serveOperator, type Answer, visibleRegistry } from "./operator.js";
import { privateJson, readsActivity, type RouteContext } from "./shared.js";

const HIDDEN_ROWS_EXAMINED = 1_000;
const HIDDEN_ROWS_PER_READ = 100;

function enrichActivityActorLabels(page: ActivityPage, auth: readonly InboundAuth[]): Effect.Effect<ActivityReadPage> {
  return resolveActorLabels(
    page.events.map((event) => event.actor),
    auth,
  ).pipe(
    Effect.map((labels) => ({
      ...page,
      events: page.events.map((event) => {
        const resolved = event.actor.id ? labels.get(actorKey(event.actor)) : undefined;
        const actor: ActivityActor = {
          kind: event.actor.kind,
          ...(event.actor.id ? { id: event.actor.id } : {}),
          ...(event.actor.namespace ? { namespace: event.actor.namespace } : {}),
        };
        const {
          packageVersion: suppliedPackageVersion,
          clientName: suppliedName,
          clientVersion: suppliedVersion,
          classification: _classification,
          resultBytes: _resultBytes,
          kind: _kind,
          drift: _drift,
          operation: _operation,
          friction: suppliedFriction,
          pool: _pool,
          actorBasis: _actorBasis,
          ...record
        } = event;
        const packageVersion = activityPackageVersion(suppliedPackageVersion);
        const clientName = activityClientFact(suppliedName, "name");
        const clientVersion = activityClientFact(suppliedVersion, "version");
        return {
          ...record,
          ...(event.kind !== "operation" && suppliedFriction !== undefined ? { friction: suppliedFriction } : {}),
          ...activityBehaviorFacts(event),
          ...(packageVersion !== undefined ? { packageVersion } : {}),
          ...(clientName !== undefined ? { clientName } : {}),
          ...(clientVersion !== undefined ? { clientVersion } : {}),
          actor: resolved ? { ...actor, label: resolved } : actor,
        };
      }),
    })),
  );
}

function activityRead(context: RouteContext): Effect.Effect<Response, Answer> {
  const { url, opts } = context;
  return Effect.gen(function* () {
    const authz = yield* authorized(context);
    if (!readsActivity(context.opts, authz)) return yield* refuse("not found", 404);
    const registry = yield* visibleRegistry(context, authz);
    if (
      opts.config.activity?.readGate &&
      !(yield* Effect.promise(async () => opts.config.activity?.readGate!(authz.actor)))
    ) {
      return yield* refuse("forbidden", 403);
    }
    const list = opts.config.activity?.store.list?.bind(opts.config.activity?.store);
    if (!list) return yield* refuse("activity history is not configured", 404);
    const visible = (event: ActivityPage["events"][number]) => activityEventVisible(context, authz, registry, event);
    const cursor = url.searchParams.get("cursor") ?? undefined;
    if (cursor && cursor.length > 500) return yield* refuse("invalid cursor", 400);
    const requestedLimit = Number(url.searchParams.get("limit") ?? "50");
    const limit = Number.isFinite(requestedLimit) ? Math.min(100, Math.max(1, Math.trunc(requestedLimit))) : 50;
    const readPage = (cursor: string | undefined, limit: number) =>
      Effect.tryPromise({
        try: () => list({ ...(cursor !== undefined ? { cursor } : {}), limit }),
        catch: (error) => error,
      });
    return yield* Effect.gen(function* () {
      let page = yield* readPage(cursor, limit);
      const events = page.events.filter(visible);
      const seen = new Set<string>();
      const cursorAfter = getNativeActivity(opts.config.activity!.store)?.cursorAfter;
      const rowsPerRead = cursorAfter ? HIDDEN_ROWS_PER_READ : 1;
      let rowsExamined = 0;
      while (page.nextCursor && (!page.events.length || !visible(page.events[page.events.length - 1]!))) {
        if (rowsExamined >= HIDDEN_ROWS_EXAMINED) throw new Error("activity disclosure scan exhausted");
        if (seen.has(page.nextCursor)) throw new Error("activity cursor did not advance");
        seen.add(page.nextCursor);
        rowsExamined += rowsPerRead;
        page = yield* readPage(page.nextCursor, rowsPerRead);
        const boundary = cursorAfter ? page.events.findIndex(visible) : -1;
        if (cursorAfter && boundary >= 0 && boundary < page.events.length - 1)
          page = {
            events: page.events.slice(0, boundary + 1),
            nextCursor: cursorAfter(page.events[boundary]!),
          };
        events.push(...page.events.filter(visible));
      }
      return { events, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
    }).pipe(
      Effect.flatMap((page) => enrichActivityActorLabels(page, authz.identity.interactive ? opts.config.auth : [])),
      Effect.map((page) => privateJson(page)),
      Effect.catchDefect((defect) => Effect.fail(defect)),
      Effect.catch((error) => {
        if (error instanceof InvalidActivityCursorError) {
          return refuse(error.message, 400);
        }
        logFailure(opts.config.logger, "activity read failed", failureRecord({}, error), "error");
        return refuse("activity history is temporarily unavailable", 503);
      }),
    );
  });
}

export async function routeActivity(context: RouteContext): Promise<Response | null> {
  const { path, request } = context;
  if (path !== "/ui/activity" && path !== "/ui/api/activity") return null;
  if (request.method !== "GET") {
    return privateJson({ error: "method not allowed" }, { status: 405 });
  }
  return serveOperator(activityRead(context), request.signal);
}
