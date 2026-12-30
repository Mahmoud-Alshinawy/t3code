import {
  type AgentLendBorrowedLease,
  type AgentLendLendableAgent,
  type AgentLendPeer,
  type AgentLendPeerCatalog,
  agentLendInstanceIdForLease,
} from "@t3tools/contracts/agentLend";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";

export function makePeer(overrides: Partial<AgentLendPeer> = {}): AgentLendPeer {
  return {
    id: "peer-alice",
    name: "Alice",
    role: "lender",
    address: null,
    lan: null,
    tailscale: null,
    spkiPin: null,
    trusted: true,
    revoked: false,
    autoApprove: null,
    addedAt: null,
    lastSeenAt: null,
    ...overrides,
  };
}

export function makeAgent(overrides: Partial<AgentLendLendableAgent> = {}): AgentLendLendableAgent {
  return {
    agent: "claude",
    provider: null,
    providers: [],
    proxyProviders: [],
    label: null,
    available: true,
    reason: null,
    quotaKind: "percent_windows",
    proxyCapable: true,
    models: [],
    usage: {
      fiveHourPct: 14,
      weeklyPct: 40,
      fiveHourResetsAt: "2099-01-01T02:00:00.000Z",
      weeklyResetsAt: null,
      reservePct: 20,
      observedAt: null,
    },
    ...overrides,
  };
}

export function makeCatalog(overrides: Partial<AgentLendPeerCatalog> = {}): AgentLendPeerCatalog {
  return {
    peer: makePeer(),
    online: true,
    latencyMs: 12,
    error: null,
    agents: [makeAgent()],
    ...overrides,
  };
}

export function makeLease(overrides: Partial<AgentLendBorrowedLease> = {}): AgentLendBorrowedLease {
  const leaseId = overrides.leaseId ?? "lease-1";
  return {
    leaseId,
    peerId: "peer-alice",
    peerName: "Alice",
    agent: "codex",
    provider: null,
    model: "gpt-5.5",
    allowedModels: [],
    state: "active",
    pauseReason: null,
    resetsAt: null,
    expiresAt: null,
    usedFiveHourPct: 14,
    fiveHourCapPct: 25,
    usedWeeklyPct: null,
    weeklyCapPct: null,
    usedUsd: null,
    maxUsd: null,
    usedTokens: null,
    maxTokens: null,
    fiveHourKnown: true,
    weeklyKnown: false,
    instanceId: agentLendInstanceIdForLease(leaseId),
    driver: ProviderDriverKind.make("codex"),
    ...overrides,
  };
}
