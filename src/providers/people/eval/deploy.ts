import { people } from "@zackbart/connecta/providers/people";
import type { ProviderDeploy } from "../../../../eval/support/provider-eval.js";

const SUBJECT = "alice@example.com";

export const evalDeploy: ProviderDeploy = {
  connector: (spec, options) =>
    people(spec.id, {
      ...options,
      serviceAccount: spec.credential!.value!,
      subject: SUBJECT,
    }),
};
