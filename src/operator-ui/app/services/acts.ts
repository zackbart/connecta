let acts = 0;
let presses = 0;

export interface NavigationIssue {
  readonly presses: number;
  readonly focused: WeakRef<Element> | null;
}

let navigated: NavigationIssue | null = null;

export const operatorActs = (): number => acts;

export const countOperatorAct = (press: boolean): void => {
  acts++;
  if (press) presses++;
};

const focusedNow = (): WeakRef<Element> | null => {
  const active = typeof document === "undefined" ? null : document.activeElement;
  return active === null ? null : new WeakRef(active);
};

export const navigationIssue = (): NavigationIssue => ({ presses, focused: focusedNow() });

export const recordNavigation = (issue: NavigationIssue): void => {
  navigated = issue;
};

export const lastNavigation = (): NavigationIssue => navigated ?? navigationIssue();

export const movedOnSince = (issue: NavigationIssue): boolean => {
  if (presses === issue.presses || typeof document === "undefined") return false;
  const active = document.activeElement;
  return (
    active !== null &&
    active !== document.body &&
    active.isConnected &&
    active.closest("[inert]") === null &&
    active !== issue.focused?.deref()
  );
};
