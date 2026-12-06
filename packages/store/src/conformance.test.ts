import { stateStoreContract } from "@agentic-kernel/conformance";
import { createInstanceStateStore } from "./index.js";

// The upstream contract fixes the fixture tenant to "tenant-1", so the store
// under test is bound to that instance.
stateStoreContract("instance-scoped memory store", () =>
  createInstanceStateStore({ instanceId: "tenant-1" })
);
