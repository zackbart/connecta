import { keys, optionsOf } from "../../../config-schema.js";
import { callerOf } from "../../../connector-caller.js";
import { CALL_ADMISSION, ACCOUNT, MEMBERS } from "../../../connectors/option-shapes.js";
import type { ProviderOptions } from "../../../provider.js";
import { ConnectorCallError } from "../../../errors.js";
import type { AuthenticatedIdentity, ConnectorCallAdmissionPolicy, ConnectorContext } from "../../../types.js";
import { isWorkspaceAddress, mappedAddress } from "../../../workspace-address.js";
import { allowedAccounts, type OAuthPersonalAccounts } from "../../../oauth-account.js";
import { parseServiceAccount, type GoogleServiceAccount, type ServiceAccountKey } from "./service-account.js";

export type { GoogleServiceAccount } from "./service-account.js";

/**
 * Whose Workspace account a call acts as.
 *
 * A function receives the identity an inbound auth provider authenticated for
 * this request and returns that person's Workspace address, or `undefined`
 * for a caller who has none — that call then fails closed. It is never called
 * for an open deployment's anonymous requests, for a call no request
 * admitted, or for an agent: an agent acts as the `owner` of the pool it
 * came through, and never sees the connector in a pool without one. It may be async, for
 * a directory lookup (a Clerk user id to an email, say), and receives the
 * call's cancellation signal for that; it runs once per tool call and should
 * cache what it fetches. A string is one fixed account for every caller who
 * can reach the connector, agents included and pool owners aside, for a
 * shared mailbox or scheduled work with no caller; limit who reaches it with
 * `maintainers` and the `members` of the pools that list it.
 */
export type GoogleWorkspaceSubject =
  | string
  | ((
      identity: Readonly<AuthenticatedIdentity>,
      context: GoogleSubjectContext,
    ) => string | undefined | Promise<string | undefined>);

/** What a subject mapping is told about the call it resolves for. */
export interface GoogleSubjectContext {
  /** The call's cancellation, for an async directory lookup to honor. */
  readonly signal?: AbortSignal;
}

/** The Google OAuth client a deployment registered, from its secrets. */
export interface GoogleOAuthClient {
  /** The OAuth client ID from Google Cloud console → Google Auth Platform → Clients. */
  clientId: string;
  /** Its client secret, from deployment secrets, never a literal in source. */
  clientSecret: string;
}

interface GoogleWorkspaceCommonOptions {
  purpose: string;
  title?: string;
  instructions?: string;
  callAdmission?: ConnectorCallAdmissionPolicy;
  maxResultBytes?: number;
  readOnly?: boolean;
  account?: NonNullable<ProviderOptions["account"]>;
  members?: NonNullable<ProviderOptions["members"]>;
  baseUrl?: string;
}

/** Delegation mode: a service account acting as each caller's mapped Workspace address. */
export interface GoogleServiceAccountOptions extends GoogleWorkspaceCommonOptions {
  /**
   * The delegated service account: `{ clientEmail, privateKey }` from its
   * JSON key, or the key file's whole JSON text. From deployment secrets,
   * never a literal in source. One key serves every Workspace connector.
   */
  serviceAccount: GoogleServiceAccount | string;
  /** Whose account each call acts as; see {@link GoogleWorkspaceSubject}. */
  subject: GoogleWorkspaceSubject;
  oauth?: never;
  authScope?: never;
  accounts?: never;
}

interface GoogleOAuthOptions extends GoogleWorkspaceCommonOptions {
  oauth: GoogleOAuthClient;
  authScope: "personal" | "shared";
  accounts?: GoogleOAuthAccounts;
  serviceAccount?: never;
  subject?: never;
}

type GoogleOAuthAccounts = OAuthPersonalAccounts;

/** Every Workspace product provider's options: exactly one mode. */
export type GoogleWorkspaceOptions = GoogleServiceAccountOptions | GoogleOAuthOptions;

/** The closed options every Workspace provider accepts; see `assertKnownOptions`. */
export const GOOGLE_WORKSPACE_OPTIONS = optionsOf<GoogleWorkspaceOptions>()({
  ...keys(
    "purpose",
    "subject",
    "title",
    "instructions",
    "maxResultBytes",
    "baseUrl",
    "readOnly",
    "authScope",
    "accounts",
  ),
  serviceAccount: optionsOf<GoogleServiceAccount>()(keys("clientEmail", "privateKey", "clientId")),
  account: ACCOUNT,
  members: MEMBERS,
  oauth: optionsOf<GoogleOAuthClient>()(keys("clientId", "clientSecret")),
  callAdmission: CALL_ADMISSION,
});

/** The checked, construction-time half of {@link GoogleServiceAccountOptions}. */
export interface WorkspaceConnection {
  readonly mode?: "delegation";
  purpose: string;
  account: ServiceAccountKey;
  subject: GoogleWorkspaceSubject;
}

/** The checked, construction-time half of {@link GoogleOAuthOptions}. */
export interface WorkspaceOAuthConnection {
  readonly mode: "oauth";
  purpose: string;
  client: Readonly<GoogleOAuthClient>;
  authScope: "personal" | "shared";
  /** The checked `accounts` option, as given; absent binds any account. */
  accounts?: GoogleOAuthAccounts;
}

/** Whichever mode a connection's options select. */
export type GoogleConnectionMode = WorkspaceConnection | WorkspaceOAuthConnection;

/** True when this connection's options select OAuth mode. */
export function isOAuthMode(connection: GoogleConnectionMode): connection is WorkspaceOAuthConnection {
  return connection.mode === "oauth";
}

/** Validate the shared options at construction; throws on a structural mistake. */
export function workspaceConnection(factory: string, options: GoogleServiceAccountOptions): WorkspaceConnection;
export function workspaceConnection(factory: string, options: GoogleWorkspaceOptions): GoogleConnectionMode;
export function workspaceConnection(factory: string, options: GoogleWorkspaceOptions): GoogleConnectionMode {
  const purpose = options?.purpose?.trim();
  if (!purpose) throw new Error(`${factory}() requires a non-empty purpose.`);
  const oauthMode = options.oauth !== undefined || options.authScope !== undefined;
  const delegationMode = options.serviceAccount !== undefined || options.subject !== undefined;
  if (options.accounts !== undefined && !oauthMode) {
    throw new Error(
      `${factory}() accounts restricts which Google account an OAuth-mode connection may bind; delegation acts as the subject the deployment maps instead.`,
    );
  }
  if (oauthMode && delegationMode) {
    throw new Error(
      `${factory}() takes either { serviceAccount, subject } (domain-wide delegation) or { oauth, authScope } (each connected Google account's own grant), never both.`,
    );
  }
  if (oauthMode) return { mode: "oauth", purpose, ...oauthClient(factory, options as GoogleOAuthOptions) };
  if (!delegationMode) {
    throw new Error(
      `${factory}() requires one access mode: { oauth, authScope } (each connected Google account's own grant) or { serviceAccount, subject } (domain-wide delegation).`,
    );
  }
  const account = parseServiceAccount(`${factory}()`, options.serviceAccount);
  const subject = options.subject;
  if (typeof subject === "string") {
    if (!isWorkspaceAddress(subject.trim())) {
      throw new Error(`${factory}() subject must be a Workspace email address or a function of the caller.`);
    }
    return { purpose, account, subject: subject.trim() };
  }
  if (typeof subject !== "function") {
    throw new Error(
      `${factory}() requires subject: a function from the admitted identity to a Workspace address, or one fixed address. Delegated access never guesses whose account to open.`,
    );
  }
  return { purpose, account, subject };
}

function oauthClient(
  factory: string,
  options: GoogleOAuthOptions,
): Pick<WorkspaceOAuthConnection, "client" | "authScope" | "accounts"> {
  const client = options.oauth as unknown;
  if (client === null || typeof client !== "object" || Array.isArray(client)) {
    throw new Error(
      `${factory}() OAuth mode requires oauth: { clientId, clientSecret }, the deployment's Google OAuth client from its secrets.`,
    );
  }
  const { clientId, clientSecret } = client as Partial<GoogleOAuthClient>;
  for (const [name, value] of [
    ["clientId", clientId],
    ["clientSecret", clientSecret],
  ] as const) {
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(
        `${factory}() oauth.${name} must be a non-empty string; an unset environment variable or Worker secret reads as empty.`,
      );
    }
  }
  if (options.authScope !== "personal" && options.authScope !== "shared") {
    throw new Error(
      `${factory}() OAuth mode requires authScope: "personal" (each signed-in person connects their own Google account) or "shared" (a maintainer connects one account for the pools that list this connection).`,
    );
  }
  if (options.accounts !== undefined) allowedAccounts(options.accounts, options.authScope, `${factory}() accounts`);
  return {
    client: Object.freeze({ clientId: clientId!.trim(), clientSecret: clientSecret! }),
    authScope: options.authScope,
    ...(options.accounts !== undefined ? { accounts: options.accounts } : {}),
  };
}

/**
 * The Workspace address this call acts as, resolved from config and the
 * admitted caller only. Throws before any network call when there is none.
 */
export async function subjectFor(
  provider: string,
  subject: GoogleWorkspaceSubject,
  ctx: ConnectorContext,
): Promise<string> {
  if (typeof subject === "string") return subject;
  const caller = callerOf(ctx);
  if (!caller) {
    throw new ConnectorCallError(
      "auth_required",
      `${provider} acts as the signed-in Workspace user, and this call has no admitted caller (a scheduled run, or a context no request admitted). Use a fixed subject for work with no caller.`,
    );
  }
  if (!caller.authenticated) {
    throw new ConnectorCallError(
      "auth_required",
      `${provider} acts as the signed-in Workspace user, and this deployment admitted the call without authentication. Configure inbound auth, or a fixed subject for shared use.`,
    );
  }
  if (caller.identity.agent !== undefined) {
    if (caller.pool !== undefined && isWorkspaceAddress(caller.poolOwner)) return caller.poolOwner;
    throw new ConnectorCallError(
      "auth_required",
      `${provider} acts as a pool's owner for agents, and the pool this agent reached it through has no owner. An operator sets owner on the pool in the deployment's config; nothing a call sends can choose one.`,
    );
  }
  let mapped: string | undefined;
  try {
    mapped = await subject(caller.identity, ctx.signal ? { signal: ctx.signal } : {});
  } catch (cause) {
    if (ctx.signal?.aborted) throw ctx.signal.reason;
    throw new ConnectorCallError(
      "connector_call_failed",
      `The deployment's ${provider} subject mapping threw while resolving this caller's Workspace account.`,
      { retryable: false, cause },
    );
  }
  if (mapped === undefined) {
    throw new ConnectorCallError(
      "auth_required",
      `This caller has no Google Workspace account mapped for ${provider}. An operator maps signed-in identities to Workspace addresses in the deployment's subject config; nothing a call sends can choose one.`,
    );
  }
  const address = mappedAddress(mapped);
  if (address === undefined) {
    throw new ConnectorCallError(
      "connector_call_failed",
      `The deployment's ${provider} subject mapping returned something that is not an email address.`,
      { retryable: false },
    );
  }
  return address;
}
