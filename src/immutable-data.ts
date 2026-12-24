const immutable = new WeakSet<object>();

const isContainer = (value: unknown): value is object => typeof value === "object" && value !== null;

function plainFrozenChildren(value: object): unknown[] | undefined {
  if (!Object.isFrozen(value)) return undefined;
  const prototype: unknown = Object.getPrototypeOf(value);
  const list = Array.isArray(value);
  if (prototype !== (list ? Array.prototype : Object.prototype) || Object.getOwnPropertySymbols(value).length > 0)
    return undefined;
  const children: unknown[] = [];
  for (const name of Object.getOwnPropertyNames(value)) {
    if (list && name === "length") continue;
    const field = Object.getOwnPropertyDescriptor(value, name)!;
    if (!field.enumerable || !("value" in field)) return undefined;
    children.push(field.value);
  }
  return children;
}

export function isImmutable(value: unknown): boolean {
  if (typeof value === "function" || typeof value === "symbol") return false;
  if (!isContainer(value) || immutable.has(value)) return true;
  const reached = new Set<object>([value]);
  for (const item of reached) {
    const children = plainFrozenChildren(item);
    if (!children) return false;
    for (const child of children) {
      if (typeof child === "function" || typeof child === "symbol") return false;
      if (isContainer(child) && !immutable.has(child)) reached.add(child);
    }
  }
  for (const item of reached) immutable.add(item);
  return true;
}

export function deepFreeze<T>(value: T): T {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const item = pending.pop();
    if (!isContainer(item) || Object.isFrozen(item)) continue;
    Object.freeze(item);
    for (const child of Object.values(item)) pending.push(child);
  }
  return value;
}
