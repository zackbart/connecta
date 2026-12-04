/**
 * Prescribed Connecta deployment. Configuration lives in src/connecta.config.ts;
 * this file only starts it. The environment it reads is in .env.example.
 */
import { createConnecta } from "@zackbart/connecta";
import { listen } from "@zackbart/connecta/node";
import connectaConfig from "./connecta.config.js";

const config = connectaConfig(process.env);
const connecta = createConnecta(config);
const port = Number(process.env.PORT || 8787);

listen(connecta, port);
console.log(`connecta listening on port ${port}; deployment URL ${config.publicUrl}`);
