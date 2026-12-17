import {
  AgentLendBorrowedLease,
  AgentLendBorrowedLeaseRecord,
  AgentLendOverview,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  agentLendListStatus,
  formatCountdown,
  groupAgentLendPeers,
  mergeBorrowedLeases,
  parseOptionalNumber,
  splitList,
  usageFraction,
} from "./AgentLendSettingsDetail.logic";

const decodeOverview = Schema.decodeUnknownSync(AgentLendOverview);
const decodeRecord = Schema.decodeUnknownSync(AgentLendBorrowedLeaseRecord);
const decodeLease = Schema.decodeUnknownSync(AgentLendBorrowedLease);

describe("agentLendListStatus", () => {
  it("summarizes lending, peers and a stopped daemon", () => {
    const overview = decodeOverview({
      installed: true,
      daemon: { running: false },
      lenderConfig: { enabled: true },
      peers: [
        { id: "a", name: "A" },
        { id: "b", name: "B" },
        { id: "c", name: "C", revoked: true },
      ],
    });
    expect(agentLendListStatus(overview, 1)).toEqual({
      kind: "ready",
      daemonRunning: false,
      lending: true,
      peers: 2,
      lentOut: 0,
      borrowed: 1,
    });
  });

  it("tells missing installs and setup apart", () => {
    expect(agentLendListStatus(null, 0)).toEqual({ kind: "loading" });
    expect(agentLendListStatus(decodeOverview({}), 0)).toEqual({ kind: "not-installed" });
    expect(agentLendListStatus(decodeOverview({ installed: true }), 0)).toEqual({
      kind: "not-initialized",
    });
  });

  it("pairs a single unambiguous borrower with its pinned lender, but keeps colliding borrowers separate", () => {
    const overview = decodeOverview({
      installed: true,
      daemon: { running: true },
      lenderConfig: { enabled: true },
      peers: [
        {
          id: "p-win-b",
          name: "DESKTOP-9CF2MCP",
          role: "borrower",
          lastSeenAt: "2026-01-02T00:00:00.000Z",
        },
        {
          id: "p-win-l",
          name: "DESKTOP-9CF2MCP",
          role: "lender",
          spkiPin: "sha256:win",
          lan: "192.168.1.20:7433",
        },
        {
          id: "p-b1",
          name: "fedora-pc",
          role: "borrower",
          lastSeenAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "p-b2",
          name: "fedora-pc",
          role: "borrower",
          lastSeenAt: "2026-01-02T00:00:00.000Z",
        },
        {
          id: "p-l1",
          name: "fedora-pc",
          role: "lender",
          spkiPin: "sha256:fed",
          lan: "192.168.1.24:7433",
          tailscale: "fedora-pc.tailc49762.ts.net:7433",
        },
      ],
    });
    const groups = groupAgentLendPeers(overview.peers);
    // DESKTOP-9CF2MCP pairs cleanly (1 lender + 1 borrower); colliding fedora-pc borrowers stay separate.
    expect(groups).toHaveLength(4);
    const win = groups.find((g) => g.name === "DESKTOP-9CF2MCP");
    expect(win?.borrowerPeers.map((p) => p.id)).toEqual(["p-win-b"]);
    expect(win?.lenderPeers.map((p) => p.id)).toEqual(["p-win-l"]);
    expect(win?.addresses).toEqual(["192.168.1.20:7433"]);
    expect(win?.lastSeenAt).toBe("2026-01-02T00:00:00.000Z");

    const fedGroups = groups.filter((g) => g.name === "fedora-pc");
    expect(fedGroups).toHaveLength(3);
    expect(fedGroups.map((g) => g.peers.map((p) => p.id))).toEqual([["p-l1"], ["p-b1"], ["p-b2"]]);
    expect(agentLendListStatus(overview, 0)).toMatchObject({ kind: "ready", peers: 4 });
  });
});

describe("mergeBorrowedLeases", () => {
  it("keeps running leases and adds unseen, unended book entries", () => {
    const running = decodeLease({
      leaseId: "l1",
      peerId: "p",
      peerName: "P",
      agent: "claude",
      instanceId: "agentlend_l1",
      driver: "claudeAgent",
    });
    const book = [
      decodeRecord({ leaseId: "l1", peerId: "p", peerName: "P", agent: "claude" }),
      decodeRecord({ leaseId: "l2", peerId: "p", peerName: "P", agent: "codex" }),
      decodeRecord({ leaseId: "l3", peerId: "p", peerName: "P", agent: "codex", state: "ended" }),
      decodeRecord({
        leaseId: "l4",
        peerId: "p",
        peerName: "P",
        agent: "codex",
        expiresAt: "2020-01-01T00:00:00.000Z",
      }),
    ];
    expect(mergeBorrowedLeases([running], book).map((lease) => lease.leaseId)).toEqual([
      "l1",
      "l2",
    ]);
  });
});

describe("field helpers", () => {
  it("parses optional bounded numbers", () => {
    expect(parseOptionalNumber("  ")).toBeNull();
    expect(parseOptionalNumber("25", { min: 1, max: 99 })).toBe(25);
    expect(parseOptionalNumber("0", { min: 1, max: 99 })).toBe("invalid");
    expect(parseOptionalNumber("abc")).toBe("invalid");
  });

  it("splits allowlists without blanks or repeats", () => {
    expect(splitList("a, b,,a\n c")).toEqual(["a", "b", "c"]);
  });

  it("formats countdowns and usage fractions", () => {
    expect(formatCountdown(65_000)).toBe("1:05");
    expect(formatCountdown(3_725_000)).toBe("1:02:05");
    expect(formatCountdown(-5)).toBe("0:00");
    expect(usageFraction(5, 10)).toBe(0.5);
    expect(usageFraction(15, 10)).toBe(1);
    expect(usageFraction(null, 10)).toBeNull();
  });
});
