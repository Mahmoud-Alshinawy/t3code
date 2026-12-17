import { createAgentLendEnvironmentAtoms } from "@t3tools/client-runtime/state/agent-lend";
import { connectionAtomRuntime } from "../connection/runtime.ts";
export const agentLend = createAgentLendEnvironmentAtoms(connectionAtomRuntime);
