import { forSurface } from "./code-surface.js";
import { workerExecutor } from "@zackbart/connecta/worker";
import { createConnecta } from "@zackbart/connecta";
import { accessTokens, AccessTokenManager } from "@zackbart/connecta/auth/access-tokens";
import { cloudflareAccessAuth } from "@zackbart/connecta/auth/cloudflare-access";
import { encryptedCredentialVault } from "@zackbart/connecta/credentials";
import { operatorUi } from "@zackbart/connecta/ui";
import { d1Storage } from "@zackbart/connecta/d1";
import { withAccess } from "./access-shim.js";
import { connectCcb, evalConfig, presetCredentials, type EvalComposition } from "./compose.js";
import { observePrograms, type ProgramObservation } from "./observe.js";
import { injectedD1 } from "./injected.js";
import { viaGateway } from "./gateway-fetch.js";

interface Env {
  CONNECTA_DB: D1Database;
  LOADER: WorkerLoader;
  PUBLIC_URL: string;
  CREDENTIAL_ENCRYPTION_KEY: string;
  EVAL_COMPOSITION: string;
  EVAL_GATEWAY: string;
  EVAL_GATEWAY_TOKEN: string;
  EVAL_TRANSPORT_MARKERS: string;
  EVAL_D1_LATENCY_MS: string;
}

interface Live {
  connecta: ReturnType<typeof createConnecta>;
  build(): ReturnType<typeof createConnecta>;
  token: string;
  vault: ReturnType<typeof encryptedCredentialVault>;
  programs(): ProgramObservation[];
  observeNext(): void;
  setReadOnly(value: boolean): void;
}

let live: Promise<Live> | undefined;

async function setup(env: Env): Promise<Live> {
  globalThis.fetch = viaGateway(
    globalThis.fetch.bind(globalThis),
    env.EVAL_GATEWAY,
    env.EVAL_GATEWAY_TOKEN,
    JSON.parse(env.EVAL_TRANSPORT_MARKERS),
  );
  const composition = JSON.parse(env.EVAL_COMPOSITION) as EvalComposition;
  const storage = d1Storage(injectedD1(env.CONNECTA_DB, env));
  const vault = encryptedCredentialVault(storage, env.CREDENTIAL_ENCRYPTION_KEY);
  const { token } = await new AccessTokenManager(storage, { agents: ["eval-machine"] }).rotate(
    "eval-machine",
    "eval-provisioning",
  );
  await presetCredentials(vault, composition.connectors);
  const previous: ProgramObservation[] = [];
  const timeout = composition.extra.executorTimeoutMs as number | undefined;
  const executor = () => workerExecutor({ loader: env.LOADER, ...(timeout === undefined ? {} : { timeout }) });
  let observed = observePrograms(executor(), composition.surface);
  let readOnly = composition.readOnly;
  const build = () =>
    createConnecta(
      evalConfig(
        { ...composition, readOnly },
        {
          storage,
          accessTokens: accessTokens(storage),
          publicUrl: env.PUBLIC_URL,
          executor: observed.executor,
          vault,
          ui: operatorUi(),
          auth: { auth: [cloudflareAccessAuth()], maintainers: ["eval-operator"] },
        },
      ),
    );
  const state: Live = {
    connecta: build(),
    build,
    token,
    vault,
    programs: () => [...previous, ...observed.programs],
    observeNext: () => {
      previous.push(...observed.programs);
      observed = observePrograms(executor(), composition.surface);
    },
    setReadOnly: (value) => {
      readOnly = value;
    },
  };
  await connectCcb(state.connecta, composition.connectors, env.PUBLIC_URL);
  return state;
}

export default withAccess({
  async fetch(request: Request, env: never, ctx: ExecutionContext): Promise<Response> {
    const bindings = env as unknown as Env;
    live ??= setup(bindings).catch((error: unknown) => {
      live = undefined;
      throw error;
    });
    const state = await live;
    const url = new URL(request.url);
    if (url.pathname === "/__eval/token") return Response.json({ token: state.token });
    if (url.pathname === "/__eval/programs") return Response.json(state.programs());
    if (url.pathname === "/__eval/credential" && request.method === "POST") {
      const { connector, value } = (await request.json()) as { connector: string; value: string };
      await state.vault.set(connector, value, "operator");
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/__eval/restart" && request.method === "POST") {
      const readOnly = url.searchParams.get("readOnly");
      if (readOnly !== null) state.setReadOnly(readOnly === "true");
      await state.connecta.close();
      state.observeNext();
      state.connecta = state.build();
      return new Response(null, { status: 204 });
    }
    return forSurface(state.connecta, JSON.parse(bindings.EVAL_COMPOSITION).surface ?? "six").fetch(request, env, ctx);
  },
});
