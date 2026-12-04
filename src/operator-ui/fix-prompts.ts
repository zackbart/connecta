import { renderFixPrompt, type FixPromptSpec } from "../fix-prompt.js";
import type { UiCredentialProblem, UiProblem } from "./model.js";

/**
 * Every failure the Connections page can show, with the prompt its "Copy fix
 * prompt" button puts on the clipboard.
 *
 * The signature is the guarantee. A prompt is looked up by kind and may name
 * the connector's configured id; there is no argument an error message, a
 * downstream body, or a credential could travel through, so none can reach a
 * coding agent's context by way of this page. The notice beside it is fixed
 * copy too wherever a downstream could have written the failure (see
 * `refusedNotice` in view.ts); what remains are the page's own sentences and a
 * credential form's field checks.
 */
export type FixPromptKind =
  | Exclude<UiProblem, "caller_refused">
  | UiCredentialProblem
  | "credential_test_failed"
  | "oauth_action_failed";

const CATALOGUE: Readonly<Record<FixPromptKind, FixPromptSpec>> = {
  connector_unavailable: {
    problem:
      "A connector is unavailable: its status check or catalog load failed, or did not finish before the operator page's deadline.",
    steps: [
      "Confirm the connector's downstream URL or API base in the deployment config, and that the deployment can reach it from where it runs.",
      "Check the credentials or headers the connector sends; a rejected credential often surfaces as a failed status rather than as an authorization prompt.",
      "If the downstream is slow rather than down, review the connector's timeouts and the deployment's discovery.probeTimeoutMs.",
    ],
  },
  connector_timeout: {
    problem:
      "A connector did not answer its status check or catalog load before the operator page's deadline, so it is slow or unreachable from the deployment.",
    steps: [
      "Confirm the connector's downstream URL or API base in the deployment config, and that the deployment can reach it from where it runs; an address that drops packets hangs rather than failing.",
      "Check whether the downstream is down or degraded on its own status page, and retry with Refresh once it recovers.",
      "The operator page waits up to 8 seconds for the status and catalog observation, or less when discovery.probeTimeoutMs is shorter. Agent discovery uses its own probe deadline. Check whether it can load the connector before adjusting any timeout.",
    ],
  },
  oauth_required: {
    problem:
      "A downstream OAuth connector needs authorization: no grant is stored, or the stored grant expired or was revoked and could not be refreshed.",
    steps: [
      "Reauthorize from the connector's Connection tab (Connect or Reconnect) or with authorize_connector. A lapsed grant needs no code change.",
      "If it needs reauthorizing again soon after, check that the OAuth client requests offline access or a refresh token, and that the storage holding OAuth tokens persists across restarts and is shared by every instance.",
      "If authorization cannot start at all, check the connector's OAuth client configuration. Check the exact redirect URI the OAuth client uses. For a shared grant, use the grant owner's connector id in /oauth/callback/<id>. Check grantOwner in describeConfig() when troubleshooting a sibling connector.",
    ],
  },
  credential_required: {
    problem: "A connector with an operator-managed credential slot has no usable credential stored.",
    steps: [
      "With a credential vault configured, a maintainer adds a shared credential on the operator page, and a pool member saves their own personal one from their view of it; neither needs a code change. Without a vault, configure one first.",
      "If nobody can, list the person in the deployment's maintainers for shared auth, or in the members of a pool containing the connector for personal auth.",
      "Check that the connector's credential declaration (label and fields) matches what the downstream actually needs.",
    ],
  },
  auth_required: {
    problem:
      "A connector reports that it needs authorization, and its secret lives in deployment configuration rather than in an operator-managed slot.",
    steps: [
      "Find where the connector's secret is read (usually an environment variable or Worker secret passed into the connector config) and confirm it is set in the running environment.",
      "Rotate the secret at the provider if it expired or was revoked, then update the deployment's environment, not its source.",
      "If operators should manage this secret from the page instead, declare a credential slot on the connector and configure a credential vault.",
    ],
  },
  credential_mismatch: {
    problem:
      "The credential stored for a connector does not match the fields the connector currently declares, so it cannot be used.",
    steps: [
      "If the connector's credential fields changed on purpose, re-enter the credential on the operator page so the stored fields match.",
      "If they changed by accident, restore the previous field names in the connector's credential declaration.",
    ],
  },
  credential_unreadable: {
    problem: "A stored credential exists but could not be read or decrypted.",
    steps: [
      "Check that the credential vault's encryption key in the deployment environment is the one the credential was stored with; a rotated or missing key makes every stored value unreadable.",
      "Check the storage adapter backing the vault is reachable from the deployment.",
      "If you can restore the original vault key, verify the stored credential after restoring it. If the key is permanently unavailable, obtain a replacement provider credential, then save it over the stored value. Use Test and save where the connector supports it.",
    ],
  },
  credential_test_failed: {
    problem:
      "The test for a stored connector credential failed: the downstream rejected it, or the test could not reach the downstream.",
    steps: [
      "Confirm the stored value is current at the provider (not rotated, revoked, or scoped too narrowly), and replace it on the operator page if not.",
      "Check that the connector's credential test targets the same API base and auth scheme its tool calls use.",
    ],
  },
  oauth_action_failed: {
    problem: "Restarting or disconnecting a connector's downstream OAuth from the operator page failed.",
    steps: [
      "Check that the connector implements the hooks the action needs (startAuth, finishAuth, and verifyState to connect; disconnectAuth to disconnect), and that the storage holding its OAuth state is writable.",
      "Check the connector's OAuth client configuration, including the authorization server it discovers or is given.",
      "Confirm the person is a maintainer for shared auth, or a member of a pool containing the connector for personal auth.",
    ],
  },
  catalog_failed: {
    problem: "The connector reported that it was connected, but the operator page could not load its tool catalog.",
    steps: [
      "Check that the downstream still serves a complete tools list; connecta refuses a partial catalog rather than serving part of it.",
      "Check for invalid tool schemas, duplicate tool names, or an incomplete paginated tools list.",
      "Pin or upgrade the @zackbart/connecta version if a maintained provider's catalog changed shape underneath it.",
    ],
  },
};

/** The clipboard text for one failure. Fixed by kind; see `CATALOGUE`. */
export function fixPrompt(kind: FixPromptKind, connectorId?: string): string {
  return renderFixPrompt(CATALOGUE[kind], connectorId);
}
