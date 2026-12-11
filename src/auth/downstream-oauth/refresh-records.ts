import type { OAuthTokens } from "@modelcontextprotocol/client";
import { UnauthorizedError } from "@modelcontextprotocol/client";
import { Effect } from "effect";
import { fromSignal } from "../../runtime/run.js";
import {
  OAUTH_REFRESH_LEASE_SECONDS,
  oauthRefreshActiveKeys,
  oauthRefreshKeys,
  oauthRefreshSpentKeys,
} from "../../storage/keys.js";
import { authCall, authCatch, authFlow, authInvoke, authMethod, authStorage, authStorageMany } from "../native.js";
import { type RefreshFailure } from "../oauth-token-response.js";
import { tokenExpiry } from "../oauth-grant.js";
import { nextTokenGrant, GRANT, type Grant, MAX_GRANT_WRITES, epochOf, parsed, plainObject } from "./grant-store.js";
import type { KvOAuthProvider } from "../downstream-oauth.js";
import { type RefreshWait, aborted, refreshTokensDigest, refreshWait } from "./refresh-coordinator.js";
import { oauthStateDigest } from "./consent.js";

/**
 * One redemption of one epoch's refresh token. It holds no request state: the
 * owner settles it from its own request, and joined requests only await it.
 */
export interface RefreshLease {
  spentKey: string;
  spentExpected: string | null;
  spentRaw?: string;
  key: string;
  raw: string;
}

interface StoredRefreshSpent {
  connectaOAuthRefreshSpent: 1;
  epoch: string;
  holder: string;
  activeKey: string;
  state: "outstanding" | "ambiguous" | "resolved";
  resolvedAt?: number;
}

export function storedRefreshSpent(raw: string | null): StoredRefreshSpent | undefined {
  const value = raw === null ? undefined : parsed(raw);
  return plainObject(value) &&
    value.connectaOAuthRefreshSpent === 1 &&
    typeof value.epoch === "string" &&
    typeof value.holder === "string" &&
    typeof value.activeKey === "string" &&
    (value.state === "outstanding" ||
      value.state === "ambiguous" ||
      (value.state === "resolved" && typeof value.resolvedAt === "number" && Number.isFinite(value.resolvedAt)))
    ? (value as unknown as StoredRefreshSpent)
    : undefined;
}

interface StoredRefreshLease {
  connectaOAuthRefresh: 1;
  holder: string;
  state: "claimed" | "dispatched";
  activeKey?: string;
  expiresAt: number;
  verdict?: RefreshFailure;
  completed?: true;
  tokenDigest?: string;
  predecessor?: string;
}
const REFRESH_POLL_INITIAL_MS = 50;
const REFRESH_POLL_MAX_MS = 2_000;

/** KvOAuthProvider's refresh lease and spent record methods; `authMethods` installs them. */
export const refreshRecordMethods = {
  claimRefresh: function (
    this: KvOAuthProvider,
    epoch: string,
    requested: string | null,
    signal?: AbortSignal,
    sharedWait?: RefreshWait,
  ) {
    return authFlow<Response | RefreshLease>(
      function* (this: KvOAuthProvider) {
        const waiting = sharedWait ?? refreshWait(signal);
        const wait = waiting.run;
        const read = (key: string) =>
          authCall<string | null>(wait, [authMethod(() => authStorage(this.storage, "get", [key]))]);
        const discard = () =>
          authCall<void>(wait, [
            authMethod(() =>
              authInvoke(this, "discardRefusedGrant", [requested, epoch, waiting.transfer, waiting.signal]),
            ),
          ]);
        const tokens = () =>
          authCall<OAuthTokens | undefined>(wait, [
            authMethod(() => authInvoke(this, "storedTokens", [waiting.signal])),
          ]);
        let delay = REFRESH_POLL_INITIAL_MS;
        try {
          const digest = (yield authCall(wait, [
            authMethod(() => {
              return authCall(oauthStateDigest, [requested ?? ""]) as Effect.Effect<string, unknown>;
            }),
          ])) as string;
          const key = oauthRefreshKeys.lease(epoch, digest);
          const spentKey = oauthRefreshSpentKeys.spent(digest);
          type Polled = { lease: string | null; grant: Grant; spent: string | null; active: string | null };
          const poll = (activeKey: string | undefined) =>
            authCall<Polled>(wait, [
              authMethod(() =>
                authFlow<Polled>(
                  function* (this: KvOAuthProvider) {
                    const [lease, raw, spent, active] = (yield authStorageMany(this.storage, [
                      key,
                      GRANT,
                      spentKey,
                      ...(activeKey !== undefined ? [activeKey] : []),
                    ])) as (string | null)[];
                    const grant = (yield authInvoke(this, "openGrant", [raw ?? null, waiting.signal])) as Grant;
                    if (this.bound && grant.epoch !== this.epoch) throw this.flowSuperseded();
                    return { lease: lease ?? null, grant, spent: spent ?? null, active: active ?? null };
                  }.bind(this),
                ),
              ),
            ]);
          let activeKey: string | undefined;
          while (!waiting.signal.aborted) {
            const polled = (yield poll(activeKey)) as Polled;
            const current = polled.grant.body.tokens;
            if (current?.refresh_token !== requested || (current && this.refreshedSinceRead(current, epoch))) {
              if (!current) this.recordRefreshFailure({ kind: "dead" });
              return current ? this.adoptRefresh(current) : Response.json({ error: "invalid_grant" }, { status: 400 });
            }
            const raw = polled.lease;
            const stored = raw === null ? undefined : parsed(raw);
            const committed =
              plainObject(stored) &&
              (stored.completed === true || (stored.state === "claimed" && typeof stored.predecessor === "string")) &&
              current !== undefined &&
              stored.tokenDigest ===
                ((yield authCall(wait, [
                  authMethod(() => {
                    return authCall(refreshTokensDigest, [current]) as Effect.Effect<string, unknown>;
                  }),
                ])) as string);
            const completed = committed && stored.completed === true;
            if (plainObject(stored) && (plainObject(stored.verdict) || (stored.completed === true && !committed))) {
              this.recordRefreshFailure({ kind: "dead" });
              (yield discard()) as void;
              throw new UnauthorizedError("OAuth refresh grant is no longer active.");
            }
            if (plainObject(stored) && stored.state !== "claimed" && !completed) {
              const named = typeof stored.activeKey === "string" ? stored.activeKey : undefined;
              const active =
                named === undefined
                  ? null
                  : named === activeKey
                    ? polled.active
                    : ((yield read(named)) as string | null);
              activeKey = named;
              if (active === null) {
                const refused = JSON.stringify({ ...stored, verdict: { kind: "dead" } });
                if (
                  (yield authCall(wait, [
                    authMethod(() => {
                      return authStorage<boolean>(this.storage, "compareAndSet", [key, raw, refused], () =>
                        waiting.transfer(),
                      );
                    }),
                  ])) as boolean
                ) {
                  (yield authCall(wait, [
                    authMethod(() => {
                      return authInvoke(this, "resolveRefreshSpent", [
                        { key, spentKey, spentExpected: null, raw: raw! },
                        "ambiguous",
                      ]) as Effect.Effect<void, unknown>;
                    }),
                  ])) as void;
                  this.recordRefreshFailure({ kind: "dead" });
                  (yield discard()) as void;
                  throw new UnauthorizedError("OAuth refresh outcome is unknown; authorization required.");
                }
                continue;
              }
            } else {
              const spentExpected = polled.spent;
              if (spentExpected !== null) {
                const spent = storedRefreshSpent(spentExpected);
                const consent = polled.grant.body.refreshConsent;
                if (
                  spent?.state !== "resolved" ||
                  !(
                    (committed &&
                      spent.epoch === epoch &&
                      spent.holder === (completed ? stored.holder : stored.predecessor)) ||
                    (spent.epoch !== epoch && consent?.digest === digest && consent.resolution === spentExpected)
                  )
                ) {
                  const latestLease = (yield read(key)) as string | null;
                  if (latestLease !== raw) continue;
                  if (spent?.state === "outstanding" && ((yield read(spent.activeKey)) as string | null) === null) {
                    (yield authCall(wait, [
                      authMethod(() => {
                        return authStorage<boolean>(
                          this.storage,
                          "compareAndSet",
                          [spentKey, spentExpected, JSON.stringify({ ...spent, state: "ambiguous" })],
                          () => waiting.transfer(),
                        );
                      }),
                    ])) as boolean;
                  }
                  this.recordRefreshFailure({ kind: "dead" });
                  (yield discard()) as void;
                  throw new UnauthorizedError("OAuth refresh token was already spent; authorization required.");
                }
              }
              if (
                raw === null ||
                completed ||
                (plainObject(stored) && typeof stored.expiresAt === "number" && stored.expiresAt <= this.refreshNow())
              ) {
                const predecessor = completed ? stored.holder : plainObject(stored) ? stored.predecessor : undefined;
                const claimed = JSON.stringify({
                  connectaOAuthRefresh: 1,
                  holder: crypto.randomUUID(),
                  state: "claimed",
                  expiresAt: this.refreshNow() + OAUTH_REFRESH_LEASE_SECONDS * 1000,
                  ...(committed && typeof predecessor === "string" && typeof stored.tokenDigest === "string"
                    ? {
                        predecessor,
                        tokenDigest: stored.tokenDigest,
                      }
                    : {}),
                } satisfies StoredRefreshLease);
                let won: boolean;
                try {
                  won = (yield authCall(wait, [
                    authMethod(() => {
                      return authStorage<boolean>(this.storage, "compareAndSet", [key, raw, claimed], () =>
                        waiting.transfer(),
                      );
                    }),
                  ])) as boolean;
                } catch {
                  throw this.credentialWriteError();
                }
                if (won) {
                  try {
                    const latest = (yield tokens()) as OAuthTokens | undefined;
                    if (latest?.refresh_token !== requested || (latest && this.refreshedSinceRead(latest, epoch))) {
                      (yield authCall(wait, [
                        authMethod(() => {
                          return authInvoke(this, "releaseRefresh", [
                            { key, spentKey, spentExpected, raw: claimed },
                          ]) as Effect.Effect<void, unknown>;
                        }),
                      ])) as void;
                      return latest
                        ? this.adoptRefresh(latest)
                        : Response.json({ error: "invalid_grant" }, { status: 400 });
                    }
                    return { key, spentKey, spentExpected, raw: claimed };
                  } catch (error) {
                    if (!waiting.signal.aborted) {
                      (yield authCall(wait, [
                        authMethod(() => {
                          return authInvoke(this, "releaseRefresh", [
                            { key, spentKey, spentExpected, raw: claimed },
                          ]) as Effect.Effect<void, unknown>;
                        }),
                      ])) as void;
                    }
                    throw error;
                  }
                }
              }
            }
            (yield Effect.raceAllFirst([Effect.sleep(delay), fromSignal(waiting.signal)])) as void;
            delay = Math.min(REFRESH_POLL_MAX_MS, delay * 2);
          }
        } catch (error) {
          if (!waiting.signal.aborted) throw error;
        } finally {
          if (!sharedWait) waiting.close();
        }
        throw this.refreshContended();
      }.bind(this),
    );
  },
  dispatchRefresh: function (
    this: KvOAuthProvider,
    lease: RefreshLease,
    send: () => Promise<Response>,
    waiting: RefreshWait,
  ) {
    return authFlow<Response>(
      function* (this: KvOAuthProvider) {
        const stored = parsed(lease.raw) as StoredRefreshLease;
        const epoch = (yield authInvoke(waiting, "run", [
          authMethod(() => {
            return authInvoke(this, "flowEpoch", []) as Effect.Effect<string, unknown>;
          }),
        ])) as string;
        const activeKey = oauthRefreshActiveKeys.holder(epoch, stored.holder);
        (yield authInvoke(waiting, "run", [
          authMethod(() => {
            return authStorage(this.storage, "set", [
              activeKey,
              JSON.stringify({ connectaOAuthRefresh: 1 }),
              {
                ttlSeconds: OAUTH_REFRESH_LEASE_SECONDS,
              },
            ]) as Effect.Effect<void, unknown>;
          }),
        ])) as void;
        const dispatched = JSON.stringify({
          ...stored,
          state: "dispatched",
          activeKey,
        } satisfies StoredRefreshLease);
        const won = (yield authInvoke(waiting, "run", [
          authMethod(() => authStorage<boolean>(this.storage, "compareAndSet", [lease.key, lease.raw, dispatched])),
        ])) as boolean;
        if (!won) throw this.refreshContended();
        lease.raw = dispatched;
        if (waiting.signal.aborted) throw aborted(waiting.signal);
        lease.spentRaw = JSON.stringify({
          connectaOAuthRefreshSpent: 1,
          epoch,
          holder: stored.holder,
          activeKey,
          state: "outstanding",
        } satisfies StoredRefreshSpent);
        let unspent: boolean;
        try {
          unspent = (yield authInvoke(waiting, "run", [
            authMethod(() =>
              authStorage<boolean>(this.storage, "compareAndSet", [
                lease.spentKey,
                lease.spentExpected,
                lease.spentRaw,
              ]),
            ),
          ])) as boolean;
        } catch {
          this.recordRefreshFailure({ kind: "dead" });
          throw new UnauthorizedError("OAuth refresh dispatch could not be recorded; authorization required.");
        }
        if (!unspent) {
          this.recordRefreshFailure({ kind: "dead" });
          throw new UnauthorizedError("OAuth refresh token was already spent; authorization required.");
        }
        if (waiting.signal.aborted) throw aborted(waiting.signal);
        return (yield authCall<Response>(send, [])) as Response;
      }.bind(this),
    );
  },
  releaseRefresh: function (
    this: KvOAuthProvider,
    lease: RefreshLease,
    verdict?: RefreshFailure,
    tokens?: OAuthTokens,
    resolution: "resolved" | "ambiguous" = "ambiguous",
  ) {
    return authFlow<void>(
      function* (this: KvOAuthProvider) {
        const stored = parsed(lease.raw) as StoredRefreshLease;
        const next =
          stored.state === "claimed"
            ? stored.predecessor && stored.tokenDigest
              ? JSON.stringify({
                  ...stored,
                  holder: stored.predecessor,
                  state: "dispatched",
                  completed: true,
                } satisfies StoredRefreshLease)
              : null
            : JSON.stringify({
                ...stored,
                ...(tokens
                  ? {
                      completed: true as const,
                      tokenDigest: (yield authCall(refreshTokensDigest, [tokens])) as string,
                    }
                  : { verdict: { kind: "dead" } }),
              } satisfies StoredRefreshLease);
        if (verdict) this.recordRefreshFailure(verdict);
        (yield authInvoke(this, "resolveRefreshSpent", [lease, resolution])) as void;
        const released = (yield authCatch(
          authStorage(this.storage, "compareAndSet", [lease.key, lease.raw, next]),
          () => false,
        )) as boolean;
        if (released && stored.activeKey)
          (yield authCatch(authStorage(this.storage, "delete", [stored.activeKey]), () => {})) as void;
      }.bind(this),
    );
  },
  resolveRefreshSpent: function (this: KvOAuthProvider, lease: RefreshLease, state: "resolved" | "ambiguous") {
    return authFlow<void>(
      function* (this: KvOAuthProvider) {
        try {
          const raw = lease.spentRaw ?? ((yield authStorage(this.storage, "get", [lease.spentKey])) as string | null);
          const spent = storedRefreshSpent(raw);
          const holder = (parsed(lease.raw) as StoredRefreshLease).holder;
          if (spent?.state !== "outstanding" || spent.holder !== holder) return;
          (yield authStorage(this.storage, "compareAndSet", [
            lease.spentKey,
            raw,
            JSON.stringify({
              ...spent,
              state,
              ...(state === "resolved" ? { resolvedAt: Date.now() } : {}),
            }),
          ])) as boolean;
        } catch {}
      }.bind(this),
    );
  },
  storedTokens: function (this: KvOAuthProvider, signal: AbortSignal | null = null) {
    return authFlow<OAuthTokens | undefined>(
      function* (this: KvOAuthProvider) {
        return ((yield authInvoke(this, "boundGrant", [signal])) as Grant).body.tokens;
      }.bind(this),
    );
  },
  storeRefresh: function (
    this: KvOAuthProvider,
    epoch: string,
    requested: string | null,
    tokens: OAuthTokens,
    issuer: string | undefined,
    issuedAt: number = Date.now(),
  ) {
    return authFlow<OAuthTokens | undefined>(
      function* (this: KvOAuthProvider) {
        for (let attempt = 0; attempt < MAX_GRANT_WRITES; attempt++) {
          try {
            const { raw, grant } = (yield authInvoke(this, "readGrant", [null])) as {
              raw: string | null;
              grant: Grant;
            };
            if (grant.epoch !== epoch || (issuer !== undefined && grant.body.issuer !== issuer)) return undefined;
            if (grant.body.tokens?.refresh_token !== requested) return grant.body.tokens;
            const committed = issuer !== undefined ? { ...tokens, issuer } : tokens;
            const { expiresAt: _previous, ...body } = grant.body;
            const expiresAt = tokenExpiry(committed, issuedAt);
            const next = nextTokenGrant(grant, {
              ...body,
              tokens: committed,
              ...(expiresAt !== undefined ? { expiresAt } : {}),
            });
            const encoded = (yield authInvoke(this, "encodeGrant", [next, null])) as string;
            if ((yield authStorage(this.storage, "compareAndSet", [GRANT, raw, encoded])) as boolean) {
              this.observe(next);
              return committed;
            }
          } catch {}
        }
        throw this.credentialWriteError();
      }.bind(this),
    );
  },
  discardRefusedGrant: function (
    this: KvOAuthProvider,
    refreshToken: string | null,
    epoch: string,
    beforeWrite?: () => void,
    signal?: AbortSignal,
  ) {
    return authFlow<void>(
      function* (this: KvOAuthProvider) {
        try {
          (yield authInvoke(this, "updateGrant", [
            (grant: Grant) => {
              if (grant.body.tokens?.refresh_token !== refreshToken) return undefined;
              const { tokens: _refused, expiresAt: _expiry, account: _account, ...body } = grant.body;
              return { ...grant, body };
            },
            {
              epoch,
              quiet: true,
              commit: true,
              ...(beforeWrite ? { beforeWrite } : {}),
              ...(signal ? { signal } : {}),
            },
          ])) as boolean;
        } catch {}
      }.bind(this),
    );
  },
  sweepRefreshLeases: function (this: KvOAuthProvider) {
    return authFlow<void>(
      function* (this: KvOAuthProvider) {
        try {
          const records: Array<[string, string]> = [];
          for (const key of (yield authStorage(this.storage, "list", [oauthRefreshKeys.prefix])) as string[]) {
            const raw = (yield authStorage(this.storage, "get", [key])) as string | null;
            if (raw !== null) records.push([key, raw]);
          }
          const live = epochOf((yield authStorage(this.storage, "get", [GRANT])) as string | null);
          for (const [key, raw] of records) {
            if (!key.startsWith(`${oauthRefreshKeys.prefix}${live}:`)) {
              (yield authStorage(this.storage, "compareAndSet", [key, raw, null])) as boolean;
            }
          }
        } catch {}
      }.bind(this),
    );
  },
};
