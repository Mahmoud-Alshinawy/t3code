import type {
  AgentLendRequestLeaseInput,
  AgentLendUpdateConfigInput,
} from "@t3tools/contracts/agentLend";

type Json = Record<string, unknown>;
export const record = (value: unknown): Json =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
const rows = (value: unknown): Json[] => (Array.isArray(value) ? value.map(record) : []);
// Only rename struct fields. Maps like driver_env must retain their exact keys.
export const fields = (value: unknown): Json =>
  Object.fromEntries(
    Object.entries(record(value)).map(([key, item]) => [
      key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
      item,
    ]),
  );
const seconds = (duration: unknown) => {
  if (typeof duration !== "string") return null;
  const units: Record<string, number> = { h: 3600, m: 60, s: 1, ms: 0.001, µs: 0.000001, ns: 1e-9 };
  let total = 0;
  for (const part of duration.matchAll(/([\d.]+)(ms|µs|ns|h|m|s)/g))
    total += Number(part[1]) * (units[part[2] ?? ""] ?? 0);
  return total;
};
const hours = (duration: unknown) => {
  const value = seconds(duration);
  return value === null ? null : value / 3600;
};
export const peerFields = (value: unknown) => {
  const p = record(value);
  const endpoints = record(p.endpoints);
  const policy = fields(p.auto_approve);
  return {
    ...fields(p),
    lan: endpoints.lan ?? null,
    tailscale: endpoints.tailscale ?? null,
    address: endpoints.lan || endpoints.tailscale || null,
    trusted: policy.enabled === true,
    autoApprove: p.auto_approve ? policy : null,
    lastSeenAt: String(p.last_seen_at).startsWith("0001-") ? null : (p.last_seen_at ?? null),
  };
};
const usageFields = (lease: Json) => {
  const token = record(lease.token_usage);
  if (lease.used_tokens != null || lease.token_usage == null) return {};
  return {
    usedTokens: Number(token.aggregate ?? 0) + Number(token.input ?? 0) + Number(token.output ?? 0),
  };
};
export const leaseFields = (value: unknown) =>
  ({ ...fields(value), ...usageFields(record(value)) }) as Json;
/**
 * A lender's lease status is a full snapshot whose Go fields are `omitempty`, so a missing field
 * is a zero or a cleared one, never "unchanged". A missing percentage is only a zero when the
 * lender says it has a reading for that window.
 */
export const leaseStatusFields = (value: unknown): Json => {
  if (Object.keys(record(value)).length === 0) return {};
  const status = leaseFields(value);
  return {
    resetsAt: null,
    fiveHourCapPct: null,
    weeklyCapPct: null,
    maxUsd: null,
    maxTokens: null,
    fiveHourKnown: false,
    weeklyKnown: false,
    usedFiveHourPct: status.fiveHourKnown === true ? 0 : null,
    usedWeeklyPct: status.weeklyKnown === true ? 0 : null,
    // Counters start at zero; one without a cap stays hidden until it is used.
    usedUsd: status.maxUsd == null ? null : 0,
    usedTokens: status.maxTokens == null ? null : 0,
    ...status,
  };
};
export const overviewFields = (reply: Json) => {
  const daemon = record(reply.daemon);
  const status = record(daemon.status);
  const lender = record(reply.lender_config);
  const borrower = record(reply.borrower_config);
  const peers = rows(reply.peers);
  return {
    version: reply.version ?? null,
    daemon: {
      ...fields(daemon),
      ...fields(status),
      listenAddress: status.addr ?? null,
      fiveHourPct: status.five_hour_known ? status.five_hour_pct : null,
      weeklyPct: status.weekly_known ? status.weekly_pct : null,
    },
    lenderConfig:
      reply.installed !== false && reply.lender_config
        ? {
            ...fields(lender),
            enabled: daemon.running === true,
            name: lender.display_name ?? null,
            listenAddress: lender.listen_addr ?? null,
            allowedOpenCodeProviders: lender.allowed_opencode_providers ?? [],
            openCodeGoEnabled: lender.opencode_go_enabled ?? false,
            allowedModels: lender.allowed_models ?? [],
            requireApproval: !lender.auto_approve_trusted,
            approvalTimeoutSeconds: seconds(lender.approval_timeout),
            defaultMaxHours: hours(lender.default_lease_duration),
            maxLeaseHours: hours(lender.max_lease_duration),
          }
        : null,
    borrowerConfig:
      reply.installed !== false && reply.borrower_config
        ? {
            name: borrower.display_name ?? null,
            defaultMaxHours: hours(borrower.default_lease_duration),
          }
        : null,
    peers: peers.map(peerFields),
    activeLeases: rows(status.leases)
      .filter((l) => l.state === "active" || l.state === "paused" || l.state === "pending")
      .map((l) => ({
        ...leaseStatusFields(l),
        leaseId: l.id,
        peerName: l.peer,
        peerId: peers.find((p) => p.name === l.peer)?.id ?? l.peer,
        agent: l.agent || "claude",
        state: l.state === "pending" ? "awaiting_approval" : l.state,
      })),
    borrowedLeaseBook: rows(reply.borrowed_leases).map((l) => ({
      ...leaseFields(l),
      agent: l.agent || "claude",
    })),
    doctor: rows(reply.doctor).map((c) => ({
      id: c.name,
      label: c.name,
      status: c.severity,
      message: c.detail || null,
      fix: c.fix || null,
    })),
  };
};
export const catalogFields = (reply: Json) =>
  rows(reply.peers).map((p) => ({
    peer: { id: p.peer_id, name: p.name, role: "lender" },
    online: p.online,
    latencyMs: p.online ? p.latency_ms : null,
    error: p.error || null,
    agents: rows(p.agents).map((a) => ({
      ...fields(a),
      agent: a.name,
      ...(a.name === "agy" &&
      Array.isArray(a.proxy_providers) &&
      a.proxy_providers.includes("gemini")
        ? { provider: "gemini", quotaKind: "usd_tokens_turns" }
        : {}),
      proxyCapable: Array.isArray(a.modes) && a.modes.includes("proxy"),
      providers: a.providers ?? [],
      proxyProviders: a.proxy_providers ?? [],
      models: rows(a.models).map((m, i) => ({ ...fields(m), isDefault: i === 0 })),
      usage: a.usage ? fields(a.usage) : null,
    })),
  }));
export const flags = (values: Record<string, unknown>) =>
  Object.entries(values).flatMap(([key, value]) =>
    value == null || value === "" ? [] : [`--${key}`, String(value)],
  );
export const proxyArgs = (i: AgentLendRequestLeaseInput) =>
  flags(
    i.resumeLeaseId
      ? { peer: i.peerId, resume: i.resumeLeaseId }
      : {
          peer: i.peerId,
          agent: i.agent,
          provider: i.provider,
          model: i.model,
          "5h": i.fiveHourPct,
          weekly: i.weeklyPct,
          tokens: i.maxTokens,
          usd: i.maxUsd,
          hours: i.maxHours,
        },
  );
const duration = (value: number | null | undefined, fallback: number) =>
  value === undefined ? undefined : `${(value ?? fallback) * 3600}s`;
export const configPatch = ({ lender: l, borrower: b }: AgentLendUpdateConfigInput) => ({
  lender: l && {
    display_name: l.name,
    reserve_pct: l.reservePct,
    share_usage_summary: l.shareUsageSummary,
    allowed_opencode_providers: l.allowedOpenCodeProviders,
    opencode_go_enabled: l.openCodeGoEnabled,
    allowed_models: l.allowedModels,
    default_lease_duration: duration(l.defaultMaxHours, 2),
    max_lease_duration: duration(l.maxLeaseHours, 24),
    approval_timeout:
      l.approvalTimeoutSeconds === undefined ? undefined : `${l.approvalTimeoutSeconds}s`,
    auto_approve_trusted: l.requireApproval === undefined ? undefined : !l.requireApproval,
  },
  borrower: b && { display_name: b.name, default_lease_duration: duration(b.defaultMaxHours, 1) },
});
