import type { createConnecta } from "@zackbart/connecta";
import type { Ledger } from "../fakes/service.js";
import type { ConnectorSpec, World } from "../fakes/world.js";
import type { ActiveTask } from "../tasks/types.js";

export interface ProviderFakeWorld {
  readonly state: object;
  readonly url: string;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface ProviderFake<Fake extends ProviderFakeWorld = ProviderFakeWorld> {
  create(ledger: Ledger): Fake;
  specs(fake: Fake): Omit<ConnectorSpec, "provider">[];
  saved(state: Fake["state"]): boolean;
}

type Connector = Parameters<typeof createConnecta>[0]["connectors"][number];

export interface ProviderDeploy {
  connector(spec: ConnectorSpec, options: { purpose: string }): Connector;
}

interface ProviderOutcome {
  scenario: string;
  withoutCalls?: string;
  withoutDeliveredFacts?: boolean;
}

export interface ProviderTasks {
  tasks: ActiveTask[];
  checkKinds: Record<string, { route: string[]; outcome: string[] }>;
  outcomes?: Record<string, ProviderOutcome>;
  smoke?: {
    description: string;
    tasks: ActiveTask[];
    worker?: { name: string; vars(world: World): string[] };
  };
  gatewayControls?: string[];
}
