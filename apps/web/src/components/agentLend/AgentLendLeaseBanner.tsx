import { useAtomValue } from "@effect/atom-react";
import type { AgentLendState } from "@t3tools/client-runtime/state/agent-lend";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { type AgentLendBorrowedLease, isAgentLendInstanceId } from "@t3tools/contracts/agentLend";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, T, useMessages } from "gt-react";
import { useSyncExternalStore } from "react";

import type { MessageResolver } from "~/i18n/messages";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useClientSettings } from "../../hooks/useSettings";
import { agentLendEnvironment } from "../../state/agentLend";
import type { ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import { Button } from "../ui/button";
import { AgentLendIcon } from "./AgentLendIcon";
import { agentLendPeerDisplayName } from "./agentLendPicker.logic";

/** Leases this close to their end are shown as a warning. */
const EXPIRING_SOON_MS = 10 * 60_000;

// Stands in for the live feed while nothing on screen needs it, so no subscription opens.
const idleAgentLendState = Atom.make(AsyncResult.initial()).pipe(
  Atom.withLabel("web-agent-lend-idle-state"),
) as unknown as ReturnType<typeof agentLendEnvironment.state>;

/** The environment's agent-lend feed while `enabled`; `loaded` is false until its first snapshot. */
export function useAgentLendState(
  environmentId: EnvironmentId | null,
  enabled: boolean,
): { readonly state: AgentLendState | null; readonly loaded: boolean } {
  const result = useAtomValue(
    enabled && environmentId !== null
      ? agentLendEnvironment.state(environmentId)
      : idleAgentLendState,
  );
  const state = AsyncResult.getOrElse(result, () => null);
  return { state, loaded: state !== null };
}

/** Whether a paired peer could lend to this environment. */
export function hasAgentLendLenderPeer(state: AgentLendState | null): boolean {
  return state?.overview.peers.some((peer) => !peer.revoked && peer.role !== "borrower") ?? false;
}

function parseEpochMs(iso: string | null): number | null {
  if (iso === null) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

/** "claude" → "Claude"; agent ids are lowercase slugs. */
export function agentLendAgentLabel(agent: string): string {
  return agent.length === 0 ? agent : agent[0]!.toUpperCase() + agent.slice(1);
}

function formatPercent(value: number): string {
  return `${Math.round(value * 10) / 10}%`;
}

function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function formatTokens(value: number): string {
  return new Intl.NumberFormat(undefined, { notation: "compact" }).format(value);
}

/** The caps a lease spends against, as "used / cap" pieces. */
function agentLendLeaseUsageParts(
  lease: AgentLendBorrowedLease,
  resolve: MessageResolver,
): string[] {
  const parts: string[] = [];
  if (lease.fiveHourCapPct !== null) {
    const used = formatPercent(lease.usedFiveHourPct ?? 0);
    const cap = formatPercent(lease.fiveHourCapPct);
    parts.push(resolve(msg`${{ used }} / ${{ cap }} 5h`));
  }
  if (lease.weeklyCapPct !== null) {
    const used = formatPercent(lease.usedWeeklyPct ?? 0);
    const cap = formatPercent(lease.weeklyCapPct);
    parts.push(resolve(msg`${{ used }} / ${{ cap }} weekly`));
  }
  if (lease.maxUsd !== null) {
    parts.push(`${formatUsd(lease.usedUsd ?? 0)} / ${formatUsd(lease.maxUsd)}`);
  }
  if (lease.maxTokens !== null) {
    const used = formatTokens(lease.usedTokens ?? 0);
    const cap = formatTokens(lease.maxTokens);
    parts.push(resolve(msg`${{ used }} / ${{ cap }} tokens`));
  }
  return parts;
}

/** The banner's live line: spend against caps and time left, or why the lease is paused. */
function agentLendLeaseSummary(
  lease: AgentLendBorrowedLease,
  nowMs: number,
  resolve: MessageResolver,
): string {
  const parts: string[] = [];
  if (lease.state === "paused") {
    parts.push(lease.pauseReason ?? resolve(msg("Paused by the lender")));
    const resetsAtMs = parseEpochMs(lease.resetsAt);
    if (resetsAtMs !== null && resetsAtMs > nowMs) {
      const time = formatDuration(resetsAtMs - nowMs, resolve);
      parts.push(resolve(msg`resets in ${{ time }}`));
    }
    return parts.join(" · ");
  }
  parts.push(...agentLendLeaseUsageParts(lease, resolve));
  const expiresAtMs = parseEpochMs(lease.expiresAt);
  if (expiresAtMs !== null) {
    const time = formatDuration(expiresAtMs - nowMs, resolve);
    parts.push(expiresAtMs > nowMs ? resolve(msg`${{ time }} left`) : resolve(msg("Expiring now")));
  }
  return parts.length > 0 ? parts.join(" · ") : resolve(msg("Lease is active"));
}

function readMinuteMs() {
  return Date.parse(`${minuteTick.getSnapshot()}:00.000Z`);
}

/** Re-renders on the minute tick on its own, so the chat around it does not. */
function AgentLendLeaseSummary({ lease }: { readonly lease: AgentLendBorrowedLease }) {
  const m = useMessages();
  const nowMs = useSyncExternalStore(minuteTick.subscribe, readMinuteMs, readMinuteMs);
  return <>{agentLendLeaseSummary(lease, nowMs, m)}</>;
}

export interface AgentLendLeaseBannerProps {
  readonly environmentId: EnvironmentId;
  /** The model selection the thread sends with next. */
  readonly selectedInstanceId: ProviderInstanceId | null;
  /** Moves the thread to this machine's own provider; a null driver means its default. */
  readonly onSwitchToOwnProvider: (driver: ProviderDriverKind | null) => void;
  readonly onOpenBorrowPicker: () => void;
}

/** A notice while the thread sends with a borrowed lease, or with one that has ended. */
export function useAgentLendLeaseBannerItem(
  props: AgentLendLeaseBannerProps,
  providedResolve?: MessageResolver,
): ComposerBannerStackItem | null {
  const borrowed =
    props.selectedInstanceId !== null && isAgentLendInstanceId(props.selectedInstanceId);
  const feed = useAgentLendState(props.environmentId, borrowed);
  return useAgentLendLeaseBannerItemFromFeed(
    props.selectedInstanceId,
    feed,
    props,
    providedResolve,
  );
}

/** The banner for a feed already read: what `useAgentLendLeaseBannerItem` shows. */
export function useAgentLendLeaseBannerItemFromFeed(
  selectedInstanceId: ProviderInstanceId | null,
  feed: { readonly state: AgentLendState | null; readonly loaded: boolean },
  handlers: Pick<AgentLendLeaseBannerProps, "onSwitchToOwnProvider" | "onOpenBorrowPicker">,
  providedResolve?: MessageResolver,
): ComposerBannerStackItem | null {
  const currentMessages = useMessages();
  const nicknames = useClientSettings((settings) => settings.agentLendPeerNicknames);
  const resolve = providedResolve ?? currentMessages;
  const borrowed = selectedInstanceId !== null && isAgentLendInstanceId(selectedInstanceId);
  const { state, loaded } = feed;
  const props = { selectedInstanceId, ...handlers };
  const lease = borrowed
    ? (state?.activeLeases.find((candidate) => candidate.instanceId === props.selectedInstanceId) ??
      null)
    : null;
  const expiresAtMs = lease === null ? null : parseEpochMs(lease.expiresAt);
  const expiringSoon = useDeadlinePassed(
    expiresAtMs === null ? null : expiresAtMs - EXPIRING_SOON_MS,
  );
  // Until the first snapshot nothing is known, so an ended lease is not reported yet.
  if (!borrowed || !loaded) return null;
  if (lease === null || lease.state === "ended") {
    const known = state?.overview.borrowedLeaseBook.find(
      (candidate) => candidate.instanceId === props.selectedInstanceId,
    );
    const driver = lease?.driver ?? known?.driver ?? null;
    return {
      id: `agent-lend-lease-ended:${props.selectedInstanceId}`,
      variant: "warning",
      group: "environment",
      icon: <AgentLendIcon />,
      title: resolve(msg("Borrowed session ended")),
      description: resolve(
        msg("Switch back to your own provider or borrow a new lease to continue this thread."),
      ),
      actions: (
        <>
          <Button size="xs" variant="ghost" onClick={() => props.onSwitchToOwnProvider(driver)}>
            <T>Switch to my provider</T>
          </Button>
          <Button size="xs" variant="ghost" onClick={props.onOpenBorrowPicker}>
            <T>Borrow again</T>
          </Button>
        </>
      ),
    };
  }
  const paused = lease.state === "paused";
  const agent = agentLendAgentLabel(lease.agent);
  const peer = agentLendPeerDisplayName(lease.peerName, nicknames);
  return {
    id: `agent-lend-lease:${lease.leaseId}`,
    variant: paused || expiringSoon ? "warning" : "info",
    group: "environment",
    icon: <AgentLendIcon />,
    title: paused
      ? resolve(msg`Paused · ${{ peer }}'s ${{ agent }}`)
      : resolve(msg`Borrowing ${{ agent }} from ${{ peer }}`),
    description: <AgentLendLeaseSummary lease={lease} />,
  };
}
