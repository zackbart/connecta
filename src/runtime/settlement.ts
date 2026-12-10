import { Effect, type Exit } from "effect";

export class Settlement<A, E = never> {
  private exit: Exit.Exit<A, E> | undefined;
  private readonly wakers = new Set<() => void>();

  /** The recorded outcome; undefined until `settle` runs. */
  get outcome(): Exit.Exit<A, E> | undefined {
    return this.exit;
  }

  /** Record the first outcome and wake each waiter in its own request. */
  settle(exit: Exit.Exit<A, E>): boolean {
    if (this.exit) return false;
    this.exit = exit;
    const wakers = [...this.wakers];
    this.wakers.clear();
    for (const wake of wakers) wake();
    return true;
  }

  /** The outcome, waited for by a fiber that resumes in its own request. */
  wait(): Effect.Effect<A, E> {
    return Effect.suspend(
      () =>
        this.exit ??
        Effect.callback<A, E>((resume) => {
          let wake!: () => void;
          void new Promise<void>((resolve) => {
            wake = resolve;
          }).then(() => resume(this.exit!));
          this.wakers.add(wake);
          return Effect.sync(() => {
            this.wakers.delete(wake);
          });
        }),
    );
  }
}
