type WorkerFetch = (request: Request, env: never, ctx: ExecutionContext) => Promise<Response>;

export function withAccess(inner: { fetch: WorkerFetch }) {
  return {
    fetch(request: Request, env: never, ctx: ExecutionContext): Promise<Response> {
      const access = {
        aud: "connecta-eval",
        getIdentity: async () => ({
          user_uuid: request.headers.get("x-eval-user") === "eval-member" ? "eval-member" : "eval-operator",
          email: "operator@example.com",
        }),
      };
      const forwarded = {
        waitUntil: (promise: Promise<unknown>) => ctx.waitUntil(promise),
        passThroughOnException: () => ctx.passThroughOnException(),
        props: ctx.props,
        access,
      } as unknown as ExecutionContext;
      return inner.fetch(request, env, forwarded);
    },
  };
}
