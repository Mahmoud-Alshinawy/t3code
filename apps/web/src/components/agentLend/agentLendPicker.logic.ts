import type {
  AgentLendBorrowedLease,
  AgentLendLendableAgent,
  AgentLendLendableModel,
  AgentLendPeer,
  AgentLendPeerCatalog,
} from "@t3tools/contracts/agentLend";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";

import { randomUUID } from "../../lib/utils";

const DRIVER_BY_AGENT: Readonly<Record<string, string>> = {
  claude: "claudeAgent",
  codex: "codex",
  opencode: "opencode",
  "opencode-go": "opencode",
  agy: "antigravity",
  gemini: "antigravity",
};

const SUBSCRIPTION_AGENTS = new Set(["claude", "codex", "opencode-go"]);

/** The T3 driver whose logo stands for a lendable agent. */
function agentLendDriverKind(agent: string): ProviderDriverKind {
  return ProviderDriverKind.make(
    Object.hasOwn(DRIVER_BY_AGENT, agent) ? DRIVER_BY_AGENT[agent]! : "opencode",
  );
}

/** A display name: Claude, Codex, OpenCode Go, OpenCode (provider) or Gemini. */
const PRODUCT_NAME_BY_AGENT: Readonly<Record<string, string>> = {
  claude: "Claude",
  codex: "Codex",
  "opencode-go": "OpenCode Go",
  opencode: "OpenCode",
  agy: "Gemini",
  gemini: "Gemini",
};

/** A display name: Claude, Codex, OpenCode Go, OpenCode (provider) or Gemini. Product names. */
export function agentLendAgentLabel(agent: string, provider: string | null): string {
  const name = Object.hasOwn(PRODUCT_NAME_BY_AGENT, agent) ? PRODUCT_NAME_BY_AGENT[agent]! : agent;
  // OpenCode Go is one plan; plain OpenCode names the provider it bills.
  return provider && agent !== "opencode-go" ? `${name} (${provider})` : name;
}

/** Subscription agents are capped by 5h/weekly percentages; the rest by a USD budget. */
export function isAgentLendSubscriptionAgent(
  agent: Pick<AgentLendLendableAgent, "agent" | "quotaKind">,
): boolean {
  if (agent.quotaKind === "percent_windows") return true;
  if (agent.quotaKind === "usd_tokens_turns") return false;
  return SUBSCRIPTION_AGENTS.has(agent.agent);
}

/** Credit-based / pay-per-use agents (OpenCode USD, Gemini) are omitted from the usage panel. */
export function isAgentLendUsagePanelChoice(choice: AgentLendAgentChoice): boolean {
  return choice.subscription && choice.agent.agent !== "agy" && choice.agent.agent !== "gemini";
}

/** Trimmed nickname for a paired device name when set and distinct from the raw device name. */
export function resolveAgentLendPeerNickname(
  deviceName: string,
  nicknames?: Readonly<Record<string, string>>,
): string | null {
  if (!nicknames) return null;
  const raw = Object.hasOwn(nicknames, deviceName) ? nicknames[deviceName] : undefined;
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0 || trimmed === deviceName) return null;
  return trimmed;
}

/** Preferred label for a paired device: user nickname when set, else its device name. */
export function agentLendPeerDisplayName(
  deviceName: string,
  nicknames?: Readonly<Record<string, string>>,
): string {
  return resolveAgentLendPeerNickname(deviceName, nicknames) ?? deviceName;
}

/** One row a friend can lend: an agent, or an OpenCode agent on one of its providers. */
export interface AgentLendAgentChoice {
  readonly key: string;
  readonly agent: AgentLendLendableAgent;
  readonly provider: string | null;
  readonly label: string;
  readonly driverKind: ProviderDriverKind;
  readonly subscription: boolean;
  /** Why the lender cannot lend it: their own text when they gave one. */
  readonly disabled: {
    readonly kind: "unavailable" | "notProxy";
    readonly detail: string | null;
  } | null;
  readonly models: ReadonlyArray<AgentLendLendableModel>;
}

export function agentLendAgentChoices(
  agents: ReadonlyArray<AgentLendLendableAgent>,
): AgentLendAgentChoice[] {
  return agents.flatMap((agent): AgentLendAgentChoice[] => {
    const providers =
      agent.provider !== null
        ? [agent.provider]
        : agent.agent === "opencode"
          ? agent.proxyProviders.length > 0
            ? agent.proxyProviders
            : agent.providers
          : [];
    const disabled = !agent.available
      ? { kind: "unavailable" as const, detail: agent.reason }
      : !agent.proxyCapable
        ? { kind: "notProxy" as const, detail: agent.reason }
        : null;
    const base = {
      agent,
      driverKind: agentLendDriverKind(agent.agent),
      subscription: isAgentLendSubscriptionAgent(agent),
      disabled,
      models: agent.models,
    };
    if (providers.length === 0) {
      return [
        {
          ...base,
          key: agent.agent,
          provider: null,
          label: agent.label ?? agentLendAgentLabel(agent.agent, null),
        },
      ];
    }
    return providers.map((provider) => ({
      ...base,
      key: `${agent.agent}:${provider}`,
      provider,
      label: agentLendAgentLabel(agent.agent, provider),
      // A provider-specific row lists only that provider's models when the lender grouped them.
      models: agent.models.some((model) => model.group !== null)
        ? agent.models.filter((model) => model.group === null || model.group === provider)
        : agent.models,
    }));
  });
}

const CLI_NAMES: Readonly<Record<string, string>> = {
  claudeAgent: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
};

/** The program to install before a driver's agents can be borrowed. */
export const agentLendCliName = (driverKind: ProviderDriverKind): string =>
  CLI_NAMES[driverKind] ?? driverKind;

/** A paired lender with what the last probe found there, if anything. */
export interface AgentLendFriend {
  readonly peer: AgentLendPeer;
  readonly catalog: AgentLendPeerCatalog | null;
}

/** Peers this machine can borrow from: probed catalogs first, then paired lenders not yet probed. */
export function agentLendFriends(
  peers: ReadonlyArray<AgentLendPeer>,
  catalogs: ReadonlyArray<AgentLendPeerCatalog>,
): AgentLendFriend[] {
  const catalogByPeerId = new Map(catalogs.map((catalog) => [catalog.peer.id, catalog]));
  const seen = new Set<string>();
  const friends: AgentLendFriend[] = [];
  for (const peer of [...catalogs.map((catalog) => catalog.peer), ...peers]) {
    if (seen.has(peer.id) || peer.role === "borrower" || peer.revoked) continue;
    seen.add(peer.id);
    friends.push({ peer, catalog: catalogByPeerId.get(peer.id) ?? null });
  }
  return friends;
}

const normalize = (text: string) => text.trim().toLocaleLowerCase();

export function agentLendLeaseMatches(
  lease: AgentLendBorrowedLease,
  query: string,
  nicknames?: Readonly<Record<string, string>>,
): boolean {
  const q = normalize(query);
  if (!q) return true;
  return [
    lease.peerName,
    resolveAgentLendPeerNickname(lease.peerName, nicknames) ?? "",
    lease.agent,
    agentLendAgentLabel(lease.agent, lease.provider),
    lease.model ?? "",
    ...lease.allowedModels,
  ].some((text) => normalize(text).includes(q));
}

/** A friend matches by nickname or device name; else the choices that match by agent or model name. */
export function agentLendFriendMatches(
  friend: AgentLendFriend,
  query: string,
  nicknames?: Readonly<Record<string, string>>,
): { readonly friend: boolean; readonly choiceKeys: ReadonlySet<string> | null } {
  const q = normalize(query);
  const nickname = resolveAgentLendPeerNickname(friend.peer.name, nicknames);
  if (
    !q ||
    normalize(friend.peer.name).includes(q) ||
    (nickname !== null && normalize(nickname).includes(q))
  ) {
    return { friend: true, choiceKeys: null };
  }
  const keys = new Set<string>();
  for (const choice of agentLendAgentChoices(friend.catalog?.agents ?? [])) {
    if (
      normalize(choice.label).includes(q) ||
      normalize(choice.agent.agent).includes(q) ||
      choice.models.some(
        (model) => normalize(model.id).includes(q) || normalize(model.label ?? "").includes(q),
      )
    ) {
      keys.add(choice.key);
    }
  }
  return { friend: keys.size > 0, choiceKeys: keys };
}

/** A synthetic usage window so lease and friend bars reuse the usage-limit copy. */
export function agentLendUsageWindow(
  id: string,
  kind: "session" | "weekly",
  label: string,
  usedPercent: number | null,
  resetsAt: string | null,
): ServerProviderUsageWindow | null {
  if (usedPercent === null) return null;
  return {
    id,
    kind,
    label,
    usedPercent: Math.min(100, Math.max(0, usedPercent)),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

export function formatAgentLendUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

export function formatAgentLendTokens(value: number): string {
  if (value >= 1_000_000) return `${Math.round(value / 100_000) / 10}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
  return String(Math.round(value));
}

/** The lease's spend against its cap, e.g. `14% / 25% 5h`, `$0.18 / $1.00` or `12k / 50k tokens`. */
export function agentLendLeaseSpend(lease: AgentLendBorrowedLease): string | null {
  if (lease.maxUsd !== null) {
    return `${formatAgentLendUsd(lease.usedUsd ?? 0)} / ${formatAgentLendUsd(lease.maxUsd)}`;
  }
  if (lease.maxTokens !== null) {
    return `${formatAgentLendTokens(lease.usedTokens ?? 0)} / ${formatAgentLendTokens(lease.maxTokens)} tokens`;
  }
  if (lease.fiveHourCapPct !== null) {
    return `${Math.round(lease.usedFiveHourPct ?? 0)}% / ${Math.round(lease.fiveHourCapPct)}% 5h`;
  }
  if (lease.weeklyCapPct !== null) {
    return `${Math.round(lease.usedWeeklyPct ?? 0)}% / ${Math.round(lease.weeklyCapPct)}% weekly`;
  }
  return null;
}

export function msUntil(iso: string | null, now: number): number | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/** A unique id `cancelLeaseRequest` can name before the lender answers. */
export function newAgentLendRequestId(): string {
  return `t3-${randomUUID()}`;
}
