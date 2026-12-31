import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/**
 * agent-lend borrows another machine's coding-agent subscription through a local API proxy. A
 * borrowed lease runs as an ephemeral provider instance whose id starts with this prefix; it never
 * lives in `settings.providerInstances`.
 */
export const AGENT_LEND_INSTANCE_PREFIX = "agentlend_";
const PROVIDER_INSTANCE_ID_MAX_CHARS = 64;
const HASH_SUFFIX_CHARS = 8;

export const isAgentLendInstanceId = (id: string): boolean =>
  id.startsWith(AGENT_LEND_INSTANCE_PREFIX);

// FNV-1a: contracts run on web and mobile too, so no node:crypto.
const fnv1aHex = (value: string): string => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(HASH_SUFFIX_CHARS, "0");
};

/** A lease's provider instance id: a valid slug, unique per lease id even after sanitizing. */
export const agentLendInstanceIdForLease = (leaseId: string): ProviderInstanceId => {
  const sanitized = leaseId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const fits =
    AGENT_LEND_INSTANCE_PREFIX.length + sanitized.length <= PROVIDER_INSTANCE_ID_MAX_CHARS;
  if (sanitized.length > 0 && sanitized === leaseId && fits) {
    return ProviderInstanceId.make(`${AGENT_LEND_INSTANCE_PREFIX}${sanitized}`);
  }
  const room =
    PROVIDER_INSTANCE_ID_MAX_CHARS - AGENT_LEND_INSTANCE_PREFIX.length - HASH_SUFFIX_CHARS - 1;
  const head = sanitized.slice(0, room) || "lease";
  return ProviderInstanceId.make(`${AGENT_LEND_INSTANCE_PREFIX}${head}_${fnv1aHex(leaseId)}`);
};

const orNull = <S extends Schema.Top>(schema: S) =>
  Schema.NullOr(schema).pipe(Schema.withDecodingDefault(Effect.succeed(null)));
const orFalse = Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false)));
const emptyArrayOf = <S extends Schema.Top>(schema: S) =>
  Schema.Array(schema).pipe(Schema.withDecodingDefault(Effect.succeed([])));

export const AgentLendUsageSummary = Schema.Struct({
  fiveHourPct: orNull(Schema.Number),
  weeklyPct: orNull(Schema.Number),
  fiveHourResetsAt: orNull(Schema.String),
  weeklyResetsAt: orNull(Schema.String),
  reservePct: orNull(Schema.Number),
  observedAt: orNull(Schema.String),
});
export type AgentLendUsageSummary = typeof AgentLendUsageSummary.Type;

export const AgentLendLendableModel = Schema.Struct({
  id: Schema.String,
  label: orNull(Schema.String),
  group: orNull(Schema.String),
  fiveHourPct: orNull(Schema.Number),
  weeklyPct: orNull(Schema.Number),
  isDefault: orFalse,
});
export type AgentLendLendableModel = typeof AgentLendLendableModel.Type;

export const AgentLendLendableAgent = Schema.Struct({
  /** `claude`, `codex`, `opencode`, `opencode-go` or `agy`. */
  agent: Schema.String,
  provider: orNull(Schema.String),
  providers: emptyArrayOf(Schema.String),
  proxyProviders: emptyArrayOf(Schema.String),
  label: orNull(Schema.String),
  available: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  reason: orNull(Schema.String),
  quotaKind: orNull(Schema.String),
  proxyCapable: orFalse,
  models: emptyArrayOf(AgentLendLendableModel),
  usage: orNull(AgentLendUsageSummary),
});
export type AgentLendLendableAgent = typeof AgentLendLendableAgent.Type;

export const AgentLendPeerAutoApprove = Schema.Struct({
  enabled: orFalse,
  maxFiveHourPct: orNull(Schema.Number),
  maxWeeklyPct: orNull(Schema.Number),
  maxUsd: orNull(Schema.Number),
  maxHours: orNull(Schema.Number),
  allowedAgents: emptyArrayOf(Schema.String),
});
export type AgentLendPeerAutoApprove = typeof AgentLendPeerAutoApprove.Type;

export const AgentLendPeer = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  role: orNull(Schema.Literals(["lender", "borrower"])),
  address: orNull(Schema.String),
  lan: orNull(Schema.String),
  tailscale: orNull(Schema.String),
  spkiPin: orNull(Schema.String),
  trusted: orFalse,
  revoked: orFalse,
  autoApprove: orNull(AgentLendPeerAutoApprove),
  addedAt: orNull(Schema.String),
  lastSeenAt: orNull(Schema.String),
});
export type AgentLendPeer = typeof AgentLendPeer.Type;

/** A peer with what a probe found there just now. */
export const AgentLendPeerCatalog = Schema.Struct({
  peer: AgentLendPeer,
  online: orFalse,
  latencyMs: orNull(Schema.Number),
  error: orNull(Schema.String),
  agents: emptyArrayOf(AgentLendLendableAgent),
});
export type AgentLendPeerCatalog = typeof AgentLendPeerCatalog.Type;

export const AgentLendDaemonStatus = Schema.Struct({
  running: orFalse,
  /** Whether the daemon is installed as a login service. */
  serviceInstalled: orFalse,
  pid: orNull(Schema.Number),
  version: orNull(Schema.String),
  listenAddress: orNull(Schema.String),
  spkiPin: orNull(Schema.String),
  reservePct: orNull(Schema.Number),
  fiveHourPct: orNull(Schema.Number),
  weeklyPct: orNull(Schema.Number),
  fiveHourResetsAt: orNull(Schema.String),
  weeklyResetsAt: orNull(Schema.String),
  error: orNull(Schema.String),
});
export type AgentLendDaemonStatus = typeof AgentLendDaemonStatus.Type;

export const AgentLendLenderConfig = Schema.Struct({
  enabled: orFalse,
  name: orNull(Schema.String),
  listenAddress: orNull(Schema.String),
  reservePct: orNull(Schema.Number),
  shareUsageSummary: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  lendableAgents: emptyArrayOf(Schema.String),
  allowedOpenCodeProviders: emptyArrayOf(Schema.String),
  openCodeGoEnabled: orFalse,
  allowedModels: emptyArrayOf(Schema.String),
  requireApproval: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  approvalTimeoutSeconds: orNull(Schema.Number),
  defaultFiveHourCapPct: orNull(Schema.Number),
  defaultWeeklyCapPct: orNull(Schema.Number),
  defaultMaxHours: orNull(Schema.Number),
  maxLeaseHours: orNull(Schema.Number),
});
export type AgentLendLenderConfig = typeof AgentLendLenderConfig.Type;

export const AgentLendBorrowerConfig = Schema.Struct({
  name: orNull(Schema.String),
  defaultFiveHourPct: orNull(Schema.Number),
  defaultWeeklyPct: orNull(Schema.Number),
  defaultMaxHours: orNull(Schema.Number),
  defaultMaxUsd: orNull(Schema.Number),
  defaultMaxTokens: orNull(Schema.Number),
});
export type AgentLendBorrowerConfig = typeof AgentLendBorrowerConfig.Type;

export const AgentLendDoctorCheck = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  status: Schema.Literals(["ok", "warn", "fail"]),
  message: orNull(Schema.String),
  fix: orNull(Schema.String),
});
export type AgentLendDoctorCheck = typeof AgentLendDoctorCheck.Type;

export const AgentLendLeaseState = Schema.Literals([
  "starting",
  "awaiting_approval",
  "active",
  "paused",
  "ended",
]);
export type AgentLendLeaseState = typeof AgentLendLeaseState.Type;

/** A borrowed lease as `agent-lend api` reports it, before T3 gives it a provider instance. */
export const AgentLendBorrowedLeaseRecord = Schema.Struct({
  leaseId: Schema.String,
  peerId: Schema.String,
  peerName: Schema.String,
  agent: Schema.String,
  provider: orNull(Schema.String),
  model: orNull(Schema.String),
  allowedModels: emptyArrayOf(Schema.String),
  state: AgentLendLeaseState.pipe(Schema.withDecodingDefault(Effect.succeed("active" as const))),
  pauseReason: orNull(Schema.String),
  resetsAt: orNull(Schema.String),
  expiresAt: orNull(Schema.String),
  usedFiveHourPct: orNull(Schema.Number),
  fiveHourCapPct: orNull(Schema.Number),
  usedWeeklyPct: orNull(Schema.Number),
  weeklyCapPct: orNull(Schema.Number),
  usedUsd: orNull(Schema.Number),
  maxUsd: orNull(Schema.Number),
  usedTokens: orNull(Schema.Number),
  maxTokens: orNull(Schema.Number),
  fiveHourKnown: orFalse,
  weeklyKnown: orFalse,
});
export type AgentLendBorrowedLeaseRecord = typeof AgentLendBorrowedLeaseRecord.Type;

/** A borrowed lease with the provider instance its threads route to. */
export const AgentLendBorrowedLease = Schema.Struct({
  ...AgentLendBorrowedLeaseRecord.fields,
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
});
export type AgentLendBorrowedLease = typeof AgentLendBorrowedLease.Type;

/** A lease this machine lent to a peer; the lender can revoke it. */
export const AgentLendLentLease = Schema.Struct({
  leaseId: Schema.String,
  peerId: Schema.String,
  peerName: Schema.String,
  agent: Schema.String,
  provider: orNull(Schema.String),
  model: orNull(Schema.String),
  state: AgentLendLeaseState.pipe(Schema.withDecodingDefault(Effect.succeed("active" as const))),
  startedAt: orNull(Schema.String),
  expiresAt: orNull(Schema.String),
  usedFiveHourPct: orNull(Schema.Number),
  fiveHourCapPct: orNull(Schema.Number),
  usedWeeklyPct: orNull(Schema.Number),
  weeklyCapPct: orNull(Schema.Number),
  usedUsd: orNull(Schema.Number),
  maxUsd: orNull(Schema.Number),
  usedTokens: orNull(Schema.Number),
  maxTokens: orNull(Schema.Number),
});
export type AgentLendLentLease = typeof AgentLendLentLease.Type;

/** A peer's request to borrow from this machine, waiting for the lender's answer. */
export const AgentLendPendingApproval = Schema.Struct({
  id: Schema.String,
  peerId: Schema.String,
  peerName: Schema.String,
  agent: Schema.String,
  provider: orNull(Schema.String),
  mode: orNull(Schema.String),
  model: orNull(Schema.String),
  weeklyPct: orNull(Schema.Number),
  fiveHourPct: orNull(Schema.Number),
  maxUsd: orNull(Schema.Number),
  maxTokens: orNull(Schema.Number),
  durationSeconds: orNull(Schema.Number),
  expiresAt: orNull(Schema.String),
  body: orNull(Schema.String),
  approveLabel: orNull(Schema.String),
});
export type AgentLendPendingApproval = typeof AgentLendPendingApproval.Type;

export const AgentLendOverview = Schema.Struct({
  installed: orFalse,
  version: orNull(Schema.String),
  binaryPath: orNull(Schema.String),
  daemon: orNull(AgentLendDaemonStatus),
  lenderConfig: orNull(AgentLendLenderConfig),
  borrowerConfig: orNull(AgentLendBorrowerConfig),
  peers: emptyArrayOf(AgentLendPeer),
  activeLeases: emptyArrayOf(AgentLendLentLease),
  borrowedLeaseBook: emptyArrayOf(AgentLendBorrowedLease),
  pendingApprovals: emptyArrayOf(AgentLendPendingApproval),
  doctor: emptyArrayOf(AgentLendDoctorCheck),
  /** Drivers whose CLI is missing here. A borrowed agent runs on this machine, so it needs one. */
  missingDrivers: emptyArrayOf(Schema.String),
});
export type AgentLendOverview = typeof AgentLendOverview.Type;

export const AgentLendSubscribeInput = Schema.Struct({
  /**
   * The client shows approval requests and lets the user answer them. They then come here instead
   * of the lender's own desktop dialog, so only claim it while that is true.
   */
  showsApprovals: Schema.optionalKey(Schema.Boolean),
});
export type AgentLendSubscribeInput = typeof AgentLendSubscribeInput.Type;

/**
 * The live feed: a `snapshot` first, then changes. `leases` are the borrowed leases running in
 * this environment now, each backed by an ephemeral provider instance.
 */
export const AgentLendStreamEvent = Schema.Union([
  Schema.TaggedStruct("snapshot", {
    overview: AgentLendOverview,
    leases: Schema.Array(AgentLendBorrowedLease),
    peerCatalogs: Schema.Array(AgentLendPeerCatalog),
  }),
  Schema.TaggedStruct("peersUpdated", { peerCatalogs: Schema.Array(AgentLendPeerCatalog) }),
  Schema.TaggedStruct("leaseUpdated", { lease: AgentLendBorrowedLease }),
  Schema.TaggedStruct("leaseRemoved", { leaseId: Schema.String, instanceId: ProviderInstanceId }),
  Schema.TaggedStruct("approvalAdded", { approval: AgentLendPendingApproval }),
  Schema.TaggedStruct("approvalResolved", {
    approvalId: Schema.String,
    approved: Schema.NullOr(Schema.Boolean),
  }),
]);
export type AgentLendStreamEvent = typeof AgentLendStreamEvent.Type;

export const AgentLendProbePeersInput = Schema.Struct({
  /** Probe only these peers; every peer when absent. */
  peerIds: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type AgentLendProbePeersInput = typeof AgentLendProbePeersInput.Type;

export const AgentLendProbePeersResult = Schema.Struct({
  peerCatalogs: Schema.Array(AgentLendPeerCatalog),
});
export type AgentLendProbePeersResult = typeof AgentLendProbePeersResult.Type;

const Percent = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }));
const NonNegative = Schema.Number.check(Schema.isGreaterThanOrEqualTo(0));

export const AgentLendRequestLeaseInput = Schema.Struct({
  peerId: TrimmedNonEmptyString,
  agent: TrimmedNonEmptyString,
  provider: Schema.optionalKey(TrimmedNonEmptyString),
  model: Schema.optionalKey(TrimmedNonEmptyString),
  fiveHourPct: Schema.optionalKey(Percent),
  weeklyPct: Schema.optionalKey(Percent),
  maxTokens: Schema.optionalKey(NonNegative),
  maxUsd: Schema.optionalKey(NonNegative),
  maxHours: Schema.optionalKey(NonNegative),
  resumeLeaseId: Schema.optionalKey(TrimmedNonEmptyString),
  /** A client-chosen id that `cancelLeaseRequest` can name before the lender answers. */
  requestId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type AgentLendRequestLeaseInput = typeof AgentLendRequestLeaseInput.Type;

export const AgentLendRequestLeaseResult = Schema.Struct({
  lease: AgentLendBorrowedLease,
  defaultModel: Schema.String,
});
export type AgentLendRequestLeaseResult = typeof AgentLendRequestLeaseResult.Type;

export const AgentLendCancelLeaseRequestInput = Schema.Struct({
  /** The `requestId` given to `requestLease`, or the waiting lease's `leaseId`. */
  requestId: TrimmedNonEmptyString,
});
export type AgentLendCancelLeaseRequestInput = typeof AgentLendCancelLeaseRequestInput.Type;

export const AgentLendCancelLeaseRequestResult = Schema.Struct({ cancelled: Schema.Boolean });
export type AgentLendCancelLeaseRequestResult = typeof AgentLendCancelLeaseRequestResult.Type;

export const AgentLendReleaseLeaseInput = Schema.Struct({ leaseId: TrimmedNonEmptyString });
export type AgentLendReleaseLeaseInput = typeof AgentLendReleaseLeaseInput.Type;

export const AgentLendRevokeLeaseInput = Schema.Struct({ leaseId: TrimmedNonEmptyString });
export type AgentLendRevokeLeaseInput = typeof AgentLendRevokeLeaseInput.Type;

/** An invite is a credential for joining this machine: show it once, never cache or log it. */
export const AgentLendCreateInviteResult = Schema.Struct({
  invite: Schema.String,
  expiresAt: orNull(Schema.String),
});
export type AgentLendCreateInviteResult = typeof AgentLendCreateInviteResult.Type;

export const AgentLendJoinPeerInput = Schema.Struct({
  invite: TrimmedNonEmptyString,
  name: Schema.optionalKey(TrimmedNonEmptyString),
});
export type AgentLendJoinPeerInput = typeof AgentLendJoinPeerInput.Type;

/**
 * Whether a pairing works both ways. `reason` says why the friend cannot borrow back; `unknown`
 * comes from an agent-lend that predates pairing both ways.
 */
export const AgentLendMutualPairing = Schema.Struct({
  mutual: Schema.Boolean,
  reason: orNull(Schema.Literals(["not_lending", "friend_outdated", "failed", "unknown"])),
  detail: orNull(Schema.String),
});
export type AgentLendMutualPairing = typeof AgentLendMutualPairing.Type;
export const AgentLendJoinPeerResult = Schema.Struct({
  ...AgentLendPeer.fields,
  pairing: Schema.optionalKey(AgentLendMutualPairing),
});
export type AgentLendJoinPeerResult = typeof AgentLendJoinPeerResult.Type;
export const AgentLendPairBackInput = Schema.Struct({ peerId: TrimmedNonEmptyString });
export type AgentLendPairBackInput = typeof AgentLendPairBackInput.Type;
export const AgentLendUpdatePeerTrustInput = Schema.Struct({
  peerId: TrimmedNonEmptyString,
  trusted: Schema.optionalKey(Schema.Boolean),
  autoApprove: Schema.optionalKey(Schema.NullOr(AgentLendPeerAutoApprove)),
});
export type AgentLendUpdatePeerTrustInput = typeof AgentLendUpdatePeerTrustInput.Type;

export const AgentLendRemovePeerInput = Schema.Struct({ peerId: TrimmedNonEmptyString });
export type AgentLendRemovePeerInput = typeof AgentLendRemovePeerInput.Type;

export const AgentLendUpdateConfigInput = Schema.Struct({
  lender: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
      name: Schema.optionalKey(TrimmedNonEmptyString),
      reservePct: Schema.optionalKey(Percent),
      shareUsageSummary: Schema.optionalKey(Schema.Boolean),
      allowedOpenCodeProviders: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
      openCodeGoEnabled: Schema.optionalKey(Schema.Boolean),
      allowedModels: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
      requireApproval: Schema.optionalKey(Schema.Boolean),
      approvalTimeoutSeconds: Schema.optionalKey(NonNegative),
      defaultMaxHours: Schema.optionalKey(Schema.NullOr(NonNegative)),
      maxLeaseHours: Schema.optionalKey(Schema.NullOr(NonNegative)),
    }),
  ),
  borrower: Schema.optionalKey(
    Schema.Struct({
      name: Schema.optionalKey(TrimmedNonEmptyString),
      defaultMaxHours: Schema.optionalKey(Schema.NullOr(NonNegative)),
    }),
  ),
});
export type AgentLendUpdateConfigInput = typeof AgentLendUpdateConfigInput.Type;

export const AgentLendInitInput = Schema.Struct({
  name: Schema.optionalKey(TrimmedNonEmptyString),
  /** Also set this machine up to lend. */
  lend: Schema.optionalKey(Schema.Boolean),
});
export type AgentLendInitInput = typeof AgentLendInitInput.Type;

export const AgentLendControlDaemonInput = Schema.Struct({
  action: Schema.Literals(["start", "stop", "restart", "install", "uninstall"]),
});
export type AgentLendControlDaemonInput = typeof AgentLendControlDaemonInput.Type;

export const AgentLendAnswerApprovalInput = Schema.Struct({
  approvalId: TrimmedNonEmptyString,
  approved: Schema.Boolean,
});
export type AgentLendAnswerApprovalInput = typeof AgentLendAnswerApprovalInput.Type;

export const AgentLendInstallCliResult = Schema.Struct({
  installed: Schema.Boolean,
  version: Schema.NullOr(Schema.String),
  binaryPath: Schema.NullOr(Schema.String),
});
export type AgentLendInstallCliResult = typeof AgentLendInstallCliResult.Type;

export const AgentLendErrorReason = Schema.Literals([
  "not_installed",
  "daemon_not_running",
  "denied",
  "timeout",
  "invalid_input",
  "command_failed",
  "unsupported",
]);
export type AgentLendErrorReason = typeof AgentLendErrorReason.Type;

/** `message` is fixed per reason or comes from agent-lend's own error text, never from `cause`. */
export class AgentLendError extends Schema.TaggedError<AgentLendError>()("AgentLendError", {
  operation: Schema.String,
  reason: AgentLendErrorReason,
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}
