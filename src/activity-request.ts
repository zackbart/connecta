import type { ActivityRequestContext } from "./activity.js";

const requests = new WeakMap<object, ActivityRequestContext>();
export function bindActivityRequest(scope: object, context: ActivityRequestContext): void {
  requests.set(scope, context);
}
export function activityRequest(scope: object | undefined): ActivityRequestContext | undefined {
  return scope ? requests.get(scope) : undefined;
}
