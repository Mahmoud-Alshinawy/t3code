import type {
  AgentLendBorrowedLease,
  AgentLendOverview,
  AgentLendPeerCatalog,
  AgentLendPendingApproval,
  AgentLendStreamEvent,
} from "@t3tools/contracts/agentLend";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** One environment's agent-lend state, as its live feed last left it. */
export interface AgentLendState {
  readonly overview: AgentLendOverview;
  readonly peerCatalogs: ReadonlyArray<AgentLendPeerCatalog>;
  /** Borrowed leases running in the environment now, each backed by a provider instance. */
  readonly activeLeases: ReadonlyArray<AgentLendBorrowedLease>;
  /** Peers' requests to borrow from the environment's machine, waiting for an answer. */
  readonly pendingApprovals: ReadonlyArray<AgentLendPendingApproval>;
}

const upsert = <A>(items: ReadonlyArray<A>, item: A, same: (a: A) => boolean) =>
  items.some(same) ? items.map((existing) => (same(existing) ? item : existing)) : [...items, item];

/** Folds one feed event into the state; events before the first snapshot are dropped. */
const applyAgentLendEvent = (
  state: AgentLendState | null,
  event: AgentLendStreamEvent,
): AgentLendState | null => {
  if (event._tag === "snapshot") {
    return {
      overview: event.overview,
      peerCatalogs: event.peerCatalogs,
      activeLeases: event.leases,
      pendingApprovals: event.overview.pendingApprovals,
    };
  }
  if (state === null) return null;
  switch (event._tag) {
    case "peersUpdated":
      return { ...state, peerCatalogs: event.peerCatalogs };
    case "leaseUpdated":
      return {
        ...state,
        activeLeases: upsert(
          state.activeLeases,
          event.lease,
          (lease) => lease.leaseId === event.lease.leaseId,
        ),
      };
    case "leaseRemoved":
      return {
        ...state,
        activeLeases: state.activeLeases.filter((lease) => lease.leaseId !== event.leaseId),
      };
    case "approvalAdded":
      return {
        ...state,
        pendingApprovals: upsert(
          state.pendingApprovals,
          event.approval,
          (approval) => approval.id === event.approval.id,
        ),
      };
    case "approvalResolved":
      return {
        ...state,
        pendingApprovals: state.pendingApprovals.filter(
          (approval) => approval.id !== event.approvalId,
        ),
      };
  }
};

export function createAgentLendEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const foldState = <E1, R1>(events: Stream.Stream<AgentLendStreamEvent, E1, R1>) =>
    events.pipe(
      Stream.scan((): AgentLendState | null => null, applyAgentLendEvent),
      Stream.filter((state): state is AgentLendState => state !== null),
    );
  const live = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:agent-lend:state",
    tag: WS_METHODS.agentLendSubscribe,
    transform: foldState,
  });
  const liveApprovals = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:agent-lend:approver-state",
    tag: WS_METHODS.agentLendSubscribe,
    // The lender's own desktop dialog stays off until this closes.
    idleTtlMs: 0,
    transform: foldState,
  });
  const overview = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:agent-lend:overview",
    tag: WS_METHODS.agentLendGetOverview,
    staleTimeMs: 10_000,
  });
  // Probing reaches every peer over the network, so a result stays fresh briefly.
  const probePeers = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:agent-lend:probe-peers",
    tag: WS_METHODS.agentLendProbePeers,
    staleTimeMs: 15_000,
  });
  const refreshOverview = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => registry.refresh(overview({ environmentId, input: {} })));
  const refreshPeers = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => registry.refresh(probePeers({ environmentId, input: {} })));
  return {
    /** The live feed folded into state: overview, peer catalogs and running leases. */
    state: (environmentId: EnvironmentId) => live({ environmentId, input: {} }),
    /** `state` with approval requests, only for UI that shows them and can answer them. */
    approverState: (environmentId: EnvironmentId) =>
      liveApprovals({ environmentId, input: { showsApprovals: true } }),
    overview,
    probePeers,
    /** Probes again, however fresh the last probe is. */
    refreshPeers,
    refreshOverview,
    // Waits for the lender's approval, so one request per peer and agent at a time.
    requestLease: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-lend:request-lease",
      tag: WS_METHODS.agentLendRequestLease,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.peerId, input.agent, input.resumeLeaseId ?? null]),
      },
    }),
    cancelLeaseRequest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-lend:cancel-lease-request",
      tag: WS_METHODS.agentLendCancelLeaseRequest,
    }),
    releaseLease: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-lend:release-lease",
      tag: WS_METHODS.agentLendReleaseLease,
      onSuccess: ({ environmentId }, registry) => refreshOverview(registry, environmentId),
    }),
    revokeLease: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-lend:revoke-lease",
      tag: WS_METHODS.agentLendRevokeLease,
      onSuccess: ({ environmentId }, registry) => refreshOverview(registry, environmentId),
    }),
    /** The invite is a credential: never cached. */
    createInvite: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-lend:create-invite",
      tag: WS_METHODS.agentLendCreateInvite,
    }),
    joinPeer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-lend:join-peer",
      tag: WS_METHODS.agentLendJoinPeer,
      onSuccess: ({ environmentId }, registry) =>
        Effect.andThen(
          refreshOverview(registry, environmentId),
          refreshPeers(registry, environmentId),
        ),
    }),
    pairBack: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-lend:pair-back",
      tag: WS_METHODS.agentLendPairBack,
      onSuccess: ({ environmentId }, registry) =>
        Effect.andThen(
          refreshOverview(registry, environmentId),
          refreshPeers(registry, environmentId),
        ),
    }),
    updatePeerTrust: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-lend:update-peer-trust",
      tag: WS_METHODS.agentLendUpdatePeerTrust,
      onSuccess: ({ environmentId }, registry) => refreshOverview(registry, environmentId),
    }),
    removePeer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-lend:remove-peer",
      tag: WS_METHODS.agentLendRemovePeer,
      onSuccess: ({ environmentId }, registry) =>
        Effect.andThen(
          refreshOverview(registry, environmentId),
          refreshPeers(registry, environmentId),
        ),
    }),
    updateConfig: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-lend:update-config",
      tag: WS_METHODS.agentLendUpdateConfig,
      onSuccess: ({ environmentId }, registry) => refreshOverview(registry, environmentId),
    }),
    init: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-lend:init",
      tag: WS_METHODS.agentLendInit,
      onSuccess: ({ environmentId }, registry) => refreshOverview(registry, environmentId),
    }),
    controlDaemon: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-lend:control-daemon",
      tag: WS_METHODS.agentLendControlDaemon,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
      onSuccess: ({ environmentId }, registry) => refreshOverview(registry, environmentId),
    }),
    // One answer per approval at a time.
    answerApproval: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-lend:answer-approval",
      tag: WS_METHODS.agentLendAnswerApproval,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.approvalId]),
      },
    }),
    installCli: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-lend:install-cli",
      tag: WS_METHODS.agentLendInstallCli,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
      onSuccess: ({ environmentId }, registry) => refreshOverview(registry, environmentId),
    }),
  };
}
