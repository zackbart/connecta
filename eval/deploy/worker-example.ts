import example from "../../examples/worker/src/index.js";
import { withAccess } from "./access-shim.js";

export default withAccess(example as unknown as Parameters<typeof withAccess>[0]);
