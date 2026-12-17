import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  AGENT_LEND_INSTANCE_PREFIX,
  AgentLendOverview,
  agentLendInstanceIdForLease,
  isAgentLendInstanceId,
} from "./agentLend.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const isProviderInstanceId = Schema.is(ProviderInstanceId);
const decodeOverview = Schema.decodeSync(AgentLendOverview);

describe("agentLendInstanceIdForLease", () => {
  it("keeps a slug-safe lease id readable", () => {
    expect(agentLendInstanceIdForLease("lease_01-abc")).toBe("agentlend_lease_01-abc");
  });

  it("always yields a valid, prefixed, deterministic instance id", () => {
    for (const leaseId of ["", "a/b:c", "lease 1", "é".repeat(10), "x".repeat(200)]) {
      const id = agentLendInstanceIdForLease(leaseId);
      expect(isProviderInstanceId(id)).toBe(true);
      expect(id.length).toBeLessThanOrEqual(64);
      expect(isAgentLendInstanceId(id)).toBe(true);
      expect(agentLendInstanceIdForLease(leaseId)).toBe(id);
    }
  });

  it("keeps lease ids that sanitize or truncate alike apart", () => {
    expect(agentLendInstanceIdForLease("a/b")).not.toBe(agentLendInstanceIdForLease("a:b"));
    expect(agentLendInstanceIdForLease("a_b")).not.toBe(agentLendInstanceIdForLease("a/b"));
    const long = "x".repeat(100);
    expect(agentLendInstanceIdForLease(`${long}1`)).not.toBe(
      agentLendInstanceIdForLease(`${long}2`),
    );
  });

  it("recognizes only its own prefix", () => {
    expect(isAgentLendInstanceId(`${AGENT_LEND_INSTANCE_PREFIX}x`)).toBe(true);
    expect(isAgentLendInstanceId("claudeAgent")).toBe(false);
  });
});

describe("AgentLendOverview", () => {
  it("decodes a sparse agent-lend reply with defaults", () => {
    const overview = decodeOverview({
      installed: true,
      peers: [{ id: "p1", name: "Desk" }],
    });
    expect(overview.peers[0]).toMatchObject({ trusted: false, address: null });
    expect(overview.daemon).toBeNull();
    expect(overview.pendingApprovals).toEqual([]);
  });
});
