// Runs the copied upstream StateStore contract against this package's store.
// The contract fixes the fixture tenant to "tenant-1", so the store under test
// is bound to that instance.
import { stateStoreContract } from "./contract/state-store-contract.js";
import { createInstanceStateStore } from "../src/index.js";

stateStoreContract("instance-scoped memory store", () =>
  createInstanceStateStore({ instanceId: "tenant-1" })
);
