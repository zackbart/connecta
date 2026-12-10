import { Context, type Brand, type Effect, type Stream } from "effect";
import type { OperatorState, PendingConfirm } from "../../view.js";

export type OAuthStartMode = "continue" | "restart";

export interface CredentialBinding {
  readonly source: string;
  readonly reference: string;
}

export type CredentialBody =
  | { value: string }
  | { binding: CredentialBinding }
  | { values: Record<string, string>; bindings?: Record<string, CredentialBinding> };

export type CandidateHandle = string & Brand.Brand<"CandidateHandle">;

export type IssuedTokenHandle = string & Brand.Brand<"IssuedTokenHandle">;

export type PreparedOAuth = { readonly refused: true } | { readonly refused: false; readonly tab: Window | null };

export interface OperatorControllerShape {
  readonly state: () => OperatorState;
  readonly changes: Stream.Stream<OperatorState>;
  readonly subscribe: (listener: () => void) => () => void;
  readonly sessionPresumed: () => boolean;
  readonly navHint: () => { activity: boolean };
  readonly accountLabel: () => string | null;
  readonly clerkSignedIn: () => boolean;

  readonly boot: Effect.Effect<void>;
  readonly routeChanged: (readPath: () => string) => Effect.Effect<void>;
  readonly returnedToTab: Effect.Effect<void>;

  readonly signIn: Effect.Effect<void>;
  readonly signOut: Effect.Effect<void>;
  readonly signInWithBearer: (value: string) => Effect.Effect<void>;
  readonly forgetBearer: Effect.Effect<void>;
  readonly retryLoad: Effect.Effect<void>;
  readonly retryCollection: Effect.Effect<void>;

  readonly focusHandled: (request: number) => Effect.Effect<void>;
  readonly focusWanted: (request: number) => Effect.Effect<boolean>;
  readonly requestFocusIfLost: (target: string) => Effect.Effect<void>;
  readonly focusDeferred: (request: number, owner: string, missing: boolean) => Effect.Effect<void>;
  readonly closeForRecovery: Effect.Effect<void>;
  readonly setConnectorFilter: (filter: string) => Effect.Effect<void>;
  readonly askConfirm: (connectorId: string, action: PendingConfirm["action"]) => Effect.Effect<void>;
  readonly cancelConfirm: (returnFocusTo: string) => Effect.Effect<void>;
  readonly editCredential: (connector: string | null) => Effect.Effect<void>;
  readonly editedCredential: (connector: string) => Effect.Effect<void>;
  readonly withdrawUntested: (connector: string) => Effect.Effect<void>;
  readonly refuseCredential: (connector: string, copy: string) => Effect.Effect<void>;
  readonly cancelTokenAction: (returnFocusTo?: string) => Effect.Effect<void>;
  readonly dismissCreatedToken: Effect.Effect<void>;

  readonly loadOperatorContract: Effect.Effect<void>;
  readonly refreshConnector: (id: string, quiet?: boolean) => Effect.Effect<void>;
  readonly stopConnectorReads: (id: string) => Effect.Effect<void>;
  readonly loadActivity: (reset: boolean) => Effect.Effect<void>;
  readonly loadAccessTokens: Effect.Effect<void>;
  readonly loadPageCollections: Effect.Effect<void>;

  readonly prepareOAuth: (connector: string, mode: OAuthStartMode) => PreparedOAuth;
  readonly startOAuth: (connector: string, mode: OAuthStartMode, prepared?: PreparedOAuth) => Effect.Effect<void>;
  readonly disconnectOAuth: (connector: string) => Effect.Effect<void>;
  readonly saveCredential: (connector: string, body: CredentialBody, verify?: "test" | "skip") => Effect.Effect<void>;
  readonly holdCredentialCandidate: (body: CredentialBody) => CandidateHandle;
  readonly untestedMatches: (connector: string, body: CredentialBody) => boolean;
  readonly holdUntestedCandidate: (connector: string, body: CredentialBody) => CandidateHandle | null;
  readonly saveHeldCredential: (
    connector: string,
    candidate: CandidateHandle,
    verify: "test" | "skip",
  ) => Effect.Effect<void>;
  readonly removeCredential: (connector: string) => Effect.Effect<void>;
  readonly testCredential: (connector: string) => Effect.Effect<void>;
  readonly prepareRotation: (name: string) => "asked" | "issue" | "none";
  readonly issuedTokenHandle: () => IssuedTokenHandle | null;
  readonly issuedToken: (handle: IssuedTokenHandle) => string | null;
  readonly rotateAgentToken: (name: string) => Effect.Effect<void>;
  readonly revokeAgentToken: (name: string) => Effect.Effect<void>;
  readonly confirmTokenAction: Effect.Effect<void>;
}

export class OperatorController extends Context.Service<OperatorController, OperatorControllerShape>()(
  "connecta/operator-ui/OperatorController",
) {}
