import { Component, Mount } from "@effect/ui";
import { Effect } from "effect";
import { OperatorController } from "../services/controller.js";

export function focusLost(): boolean {
  const active = document.activeElement;
  return (
    !active ||
    active === document.body ||
    !active.isConnected ||
    (active as HTMLButtonElement).disabled === true ||
    active.closest("[inert]") !== null
  );
}

const takeRequestedFocus = (node: HTMLElement) =>
  Effect.gen(function* () {
    const controller = yield* OperatorController;
    const { pendingFocus, focusIfLost, focusRequestId } = controller.state();
    const requested = pendingFocus === node.id || (pendingFocus === null && focusIfLost === node.id && focusLost());
    if (!requested || node.closest("[inert]")) return Component.noop;
    if (!(yield* controller.focusWanted(focusRequestId))) return Component.noop;
    node.focus();
    yield* controller.focusHandled(focusRequestId);
    return Component.noop;
  });

export const TakeRequestedFocus = Mount.make("TakeRequestedFocus", { args: {} }, takeRequestedFocus);

export const TakeLandingFocus = Mount.make("TakeLandingFocus", { args: {} }, takeRequestedFocus);
