import { describe, expect, it } from "vite-plus/test";

import {
  agentLendAgentChoices,
  agentLendAgentLabel,
  agentLendFriendMatches,
  agentLendFriends,
  agentLendLeaseSpend,
  agentLendPeerDisplayName,
  isAgentLendSubscriptionAgent,
  isAgentLendUsagePanelChoice,
  resolveAgentLendPeerNickname,
} from "./agentLendPicker.logic";
import { makeAgent, makeCatalog, makeLease, makePeer } from "./agentLendPicker.fixtures";

describe("agentLendAgentLabel", () => {
  it("names each proxy agent", () => {
    expect(agentLendAgentLabel("claude", null)).toBe("Claude");
    expect(agentLendAgentLabel("opencode-go", null)).toBe("OpenCode Go");
    expect(agentLendAgentLabel("opencode", "openrouter")).toBe("OpenCode (openrouter)");
    expect(agentLendAgentLabel("agy", null)).toBe("Gemini");
  });
});

describe("isAgentLendSubscriptionAgent", () => {
  it("follows the lender's quota kind, else the agent", () => {
    expect(isAgentLendSubscriptionAgent({ agent: "opencode", quotaKind: "usd_tokens_turns" })).toBe(
      false,
    );
    expect(isAgentLendSubscriptionAgent({ agent: "codex", quotaKind: null })).toBe(true);
    expect(isAgentLendSubscriptionAgent({ agent: "agy", quotaKind: null })).toBe(false);
  });
});

describe("agentLendAgentChoices", () => {
  it("splits OpenCode into one row per proxy provider and marks unlendable agents", () => {
    const choices = agentLendAgentChoices([
      makeAgent({ agent: "opencode", quotaKind: null, proxyProviders: ["openrouter", "zai"] }),
      makeAgent({ agent: "agy", proxyCapable: false, reason: null }),
    ]);
    expect(choices.map((choice) => choice.label)).toEqual([
      "OpenCode (openrouter)",
      "OpenCode (zai)",
      "Gemini",
    ]);
    expect(choices[0]?.subscription).toBe(false);
    expect(choices[2]?.disabled).toEqual({ kind: "notProxy", detail: null });
  });
});

describe("agentLendFriends", () => {
  it("lists lenders once, catalogs first, and drops borrowers and revoked peers", () => {
    const bob = makePeer({ id: "peer-bob", name: "Bob" });
    const friends = agentLendFriends(
      [
        makePeer(),
        bob,
        makePeer({ id: "peer-carol", role: "borrower" }),
        makePeer({ id: "peer-dan", revoked: true }),
      ],
      [makeCatalog()],
    );
    expect(friends.map((friend) => [friend.peer.name, friend.catalog !== null])).toEqual([
      ["Alice", true],
      ["Bob", false],
    ]);
  });
});

describe("agentLendFriendMatches", () => {
  it("matches a friend by name, or only the agents and models that match", () => {
    const friend = {
      peer: makePeer(),
      catalog: makeCatalog({
        agents: [
          makeAgent(),
          makeAgent({
            agent: "codex",
            models: [
              {
                id: "gpt-5.5",
                label: null,
                group: null,
                fiveHourPct: null,
                weeklyPct: null,
                isDefault: true,
              },
            ],
          }),
        ],
      }),
    };
    expect(agentLendFriendMatches(friend, "ali")).toEqual({ friend: true, choiceKeys: null });
    const byModel = agentLendFriendMatches(friend, "gpt");
    expect(byModel.friend).toBe(true);
    expect([...(byModel.choiceKeys ?? [])]).toEqual(["codex"]);
    expect(agentLendFriendMatches(friend, "zzz").friend).toBe(false);
  });
});

describe("agentLendLeaseSpend", () => {
  it("reads the cap the lease runs under", () => {
    expect(agentLendLeaseSpend(makeLease())).toBe("14% / 25% 5h");
    expect(agentLendLeaseSpend(makeLease({ usedUsd: 0.18, maxUsd: 1 }))).toBe("$0.18 / $1.00");
    expect(agentLendLeaseSpend(makeLease({ usedTokens: 12_000, maxTokens: 50_000 }))).toBe(
      "12k / 50k tokens",
    );
  });
});

describe("isAgentLendUsagePanelChoice", () => {
  it("keeps subscription quota agents and drops pay-per-use USD and Gemini", () => {
    const choices = agentLendAgentChoices([
      makeAgent({ agent: "claude", quotaKind: "percent_windows" }),
      makeAgent({ agent: "codex", quotaKind: "percent_windows" }),
      makeAgent({ agent: "opencode-go", quotaKind: "percent_windows" }),
      makeAgent({
        agent: "opencode",
        quotaKind: "usd_tokens_turns",
        proxyProviders: ["openrouter"],
      }),
      makeAgent({ agent: "agy", quotaKind: "percent_windows" }),
    ]);
    expect(choices.filter(isAgentLendUsagePanelChoice).map((c) => c.label)).toEqual([
      "Claude",
      "Codex",
      "OpenCode Go",
    ]);
  });
});

describe("peer nicknames", () => {
  it("resolves trimmed nicknames and matches searches by nickname or device name", () => {
    const nicknames = { "DESKTOP-9CF2MCP": "  Work Laptop  " };
    expect(resolveAgentLendPeerNickname("DESKTOP-9CF2MCP", nicknames)).toBe("Work Laptop");
    expect(agentLendPeerDisplayName("DESKTOP-9CF2MCP", nicknames)).toBe("Work Laptop");
    expect(agentLendPeerDisplayName("fedora-pc", nicknames)).toBe("fedora-pc");
    const friend = { peer: makePeer({ name: "DESKTOP-9CF2MCP" }), catalog: makeCatalog() };
    expect(agentLendFriendMatches(friend, "work lap", nicknames).friend).toBe(true);
    expect(agentLendFriendMatches(friend, "desktop-9cf", nicknames).friend).toBe(true);
  });
});
