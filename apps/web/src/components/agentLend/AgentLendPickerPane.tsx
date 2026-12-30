import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type {
  AgentLendBorrowedLease,
  AgentLendBorrowerConfig,
  AgentLendLendableModel,
  AgentLendPeerCatalog,
} from "@t3tools/contracts/agentLend";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { formatDuration, formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, ChevronRightIcon } from "lucide-react";
import { type KeyboardEvent, type RefObject, useContext, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { agentLendEnvironment } from "../../state/agentLend";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { getDisplayModelName, type ModelEsque } from "../chat/providerIconUtils";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { Input } from "../ui/input";
import { RefreshIcon } from "../ui/refresh-icon";
import { barColor } from "../usage/UsageLimits";
import { AgentLendIcon } from "./AgentLendIcon";
import { AgentLendRequestDialog, type AgentLendRequestTarget } from "./AgentLendRequestDialog";
import {
  type AgentLendAgentChoice,
  type AgentLendFriend,
  agentLendAgentChoices,
  agentLendAgentLabel,
  agentLendCliName,
  agentLendFriendMatches,
  agentLendFriends,
  agentLendLeaseMatches,
  agentLendLeaseSpend,
  agentLendPeerDisplayName,
  agentLendUsageWindow,
  isAgentLendUsagePanelChoice,
  msUntil,
  resolveAgentLendPeerNickname,
} from "./agentLendPicker.logic";

const SETTINGS_ROUTE = "/settings/providers";

interface AgentLendPickerPaneProps {
  readonly environmentId: EnvironmentId | null;
  readonly activeInstanceId: ProviderInstanceId;
  readonly activeModel?: string | undefined;
  readonly lockedProvider: ProviderDriverKind | null;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly getModelDisabledReason?:
    | ((instanceId: ProviderInstanceId, model: string) => string | null)
    | undefined;
  readonly onInstanceModelChange: (instanceId: ProviderInstanceId, model: string) => void;
  readonly onRequestClose?: (() => void) | undefined;
  /** Opens the borrow request dialog outside the picker so the picker can close first. */
  readonly onRequestBorrow?:
    | ((target: AgentLendRequestTarget, borrowerDefaults: AgentLendBorrowerConfig | null) => void)
    | undefined;
  /** Currently inspected peer shown in the docked side panel. */
  readonly selectedPeerId?: string | null | undefined;
  readonly onSelectPeer?: ((peerId: string | null) => void) | undefined;
  /** Moves focus back to the provider rail (ArrowLeft on an empty search). */
  readonly onFocusRail?: (() => void) | undefined;
}

/** The model picker's Agent-Lend tab: borrowed leases and the friends who can lend more. */
export function AgentLendPickerPane(props: AgentLendPickerPaneProps) {
  if (props.environmentId === null) {
    return (
      <AgentLendPickerPaneView
        {...props}
        loading={false}
        installed={false}
        refreshing={false}
        leases={[]}
        friends={[]}
        onReleaseLease={undefined}
        onRefresh={undefined}
        onRequest={undefined}
      />
    );
  }
  return <ConnectedAgentLendPickerPane {...props} environmentId={props.environmentId} />;
}

/** The feed holds every probe's result, including usage that arrived after the probe answered. */
function latestPeerCatalogs(
  feed: ReadonlyArray<AgentLendPeerCatalog> | undefined,
  probed: ReadonlyArray<AgentLendPeerCatalog> | undefined,
): ReadonlyArray<AgentLendPeerCatalog> {
  return feed?.length ? feed : (probed ?? []);
}

function ConnectedAgentLendPickerPane(
  props: AgentLendPickerPaneProps & { readonly environmentId: EnvironmentId },
) {
  const registry = useContext(RegistryContext);
  const nicknames = useClientSettings((settings) => settings.agentLendPeerNicknames);
  const stateResult = useAtomValue(agentLendEnvironment.state(props.environmentId));
  // Reading the probe runs it when the last one is stale; the cached feed shows meanwhile.
  const probeAtom = agentLendEnvironment.probePeers({
    environmentId: props.environmentId,
    input: {},
  });
  const probeResult = useAtomValue(probeAtom);
  const releaseLease = useAtomCommand(agentLendEnvironment.releaseLease);
  const [releasingLeaseIds, setReleasingLeaseIds] = useState<ReadonlySet<string>>(new Set());
  const [requestTarget, setRequestTarget] = useState<AgentLendRequestTarget | null>(null);

  const state = AsyncResult.getOrElse(stateResult, () => null);
  const probed = AsyncResult.getOrElse(probeResult, () => null);
  const friends = agentLendFriends(
    state?.overview.peers ?? [],
    latestPeerCatalogs(state?.peerCatalogs, probed?.peerCatalogs),
  );

  const release = async (lease: AgentLendBorrowedLease) => {
    setReleasingLeaseIds((ids) => new Set(ids).add(lease.leaseId));
    await releaseLease({ environmentId: props.environmentId, input: { leaseId: lease.leaseId } });
    setReleasingLeaseIds((ids) => {
      const next = new Set(ids);
      next.delete(lease.leaseId);
      return next;
    });
  };

  const handleRequest = (target: AgentLendRequestTarget) => {
    if (props.onRequestBorrow) {
      props.onRequestBorrow(target, state?.overview.borrowerConfig ?? null);
      return;
    }
    setRequestTarget(target);
  };

  return (
    <>
      <AgentLendPickerPaneView
        {...props}
        loading={AsyncResult.isInitial(stateResult)}
        installed={state?.overview.installed ?? false}
        refreshing={probeResult.waiting}
        leases={state?.activeLeases ?? []}
        friends={friends}
        missingDrivers={state?.overview.missingDrivers ?? []}
        nicknames={nicknames}
        releasingLeaseIds={releasingLeaseIds}
        onReleaseLease={(lease) => void release(lease)}
        onRefresh={() => registry.refresh(probeAtom)}
        onRequest={handleRequest}
      />
      {!props.onRequestBorrow && requestTarget ? (
        <AgentLendRequestDialog
          open
          environmentId={props.environmentId}
          target={requestTarget}
          borrowerDefaults={state?.overview.borrowerConfig ?? null}
          onOpenChange={(open) => {
            if (!open) setRequestTarget(null);
          }}
          onApproved={(result) => {
            setRequestTarget(null);
            props.onInstanceModelChange(result.lease.instanceId, result.defaultModel);
            props.onRequestClose?.();
          }}
        />
      ) : null}
    </>
  );
}

/** Right-hand column in the docked model picker: blank until a friend device is clicked. */
export function AgentLendPeerUsagePanel(props: {
  readonly environmentId: EnvironmentId | null;
  readonly peerId: string | null;
}) {
  if (props.environmentId === null || props.peerId === null) {
    return <div data-agent-lend-peer-usage-panel="empty" className="min-h-0 flex-1" />;
  }
  return (
    <ConnectedAgentLendPeerUsagePanel environmentId={props.environmentId} peerId={props.peerId} />
  );
}

function ConnectedAgentLendPeerUsagePanel(props: {
  readonly environmentId: EnvironmentId;
  readonly peerId: string;
}) {
  const nicknames = useClientSettings((settings) => settings.agentLendPeerNicknames);
  const stateResult = useAtomValue(agentLendEnvironment.state(props.environmentId));
  const probeResult = useAtomValue(
    agentLendEnvironment.probePeers({ environmentId: props.environmentId, input: {} }),
  );
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const state = AsyncResult.getOrElse(stateResult, () => null);
  const probed = AsyncResult.getOrElse(probeResult, () => null);
  const friends = agentLendFriends(
    state?.overview.peers ?? [],
    latestPeerCatalogs(state?.peerCatalogs, probed?.peerCatalogs),
  );
  const friend = friends.find((candidate) => candidate.peer.id === props.peerId) ?? null;
  return (
    <AgentLendPeerUsagePanelView
      friend={friend}
      nicknames={nicknames}
      refreshing={probeResult.waiting}
      now={now}
    />
  );
}

function AgentLendPeerUsagePanelView(props: {
  readonly friend: AgentLendFriend | null;
  readonly nicknames?: Readonly<Record<string, string>>;
  readonly refreshing?: boolean;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const { friend } = props;
  if (friend === null) {
    return <div data-agent-lend-peer-usage-panel="empty" className="min-h-0 flex-1" />;
  }
  const nickname = resolveAgentLendPeerNickname(friend.peer.name, props.nicknames);
  const online = friend.catalog?.online ?? false;
  const agents = friend.catalog?.agents ?? [];
  // Reachable, but the agent list itself failed (e.g. the lender was still
  // detecting agents): not the same as sharing nothing.
  const listFailed = online && agents.length === 0 && Boolean(friend.catalog?.error);
  const choices = agentLendAgentChoices(agents).filter(isAgentLendUsagePanelChoice);
  const hasSharedUsage = choices.some(
    (choice) =>
      choice.agent.usage !== null ||
      choice.models.some((model) => model.fiveHourPct !== null || model.weeklyPct !== null),
  );
  const reservePct =
    online && hasSharedUsage
      ? (choices
          .map((choice) => choice.agent.usage?.reservePct ?? null)
          .find((pct): pct is number => pct !== null && pct > 0) ?? null)
      : null;

  return (
    <div
      data-agent-lend-peer-usage-panel="populated"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div className="flex shrink-0 flex-col gap-0.5 border-b border-border/70 px-3 py-2">
        <div className="flex items-center justify-between gap-2">
          <span className="min-w-0 truncate text-xs font-medium text-foreground">
            {nickname ?? friend.peer.name}
          </span>
          <span
            aria-hidden
            className={cn(
              "size-2 shrink-0 rounded-full",
              online ? "bg-success" : "bg-muted-foreground/40",
            )}
          />
        </div>
        {nickname ? (
          <span className="truncate text-2xs text-muted-foreground">{friend.peer.name}</span>
        ) : null}
        {reservePct !== null ? (
          <span className="text-2xs text-muted-foreground">
            {gt`Keeps ${{ pct: Math.round(reservePct) }}% of 5h in reserve`}
          </span>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3">
        {!online ? (
          <p className="text-xs text-muted-foreground">
            {friend.catalog === null && props.refreshing ? (
              <T>Checking...</T>
            ) : (
              <T context="a friend's machine cannot be reached">Offline</T>
            )}
          </p>
        ) : listFailed ? (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {props.refreshing ? (
              <T>Checking...</T>
            ) : (
              <T>Couldn't load their agents yet. Refresh to try again.</T>
            )}
          </p>
        ) : choices.length === 0 ? (
          <p className="text-xs leading-relaxed text-muted-foreground">
            <T>Nothing to lend right now.</T>
          </p>
        ) : !hasSharedUsage ? (
          <p className="text-xs leading-relaxed text-muted-foreground">
            <T>Usage hidden by the lender.</T>
          </p>
        ) : (
          <ul className="flex flex-col gap-3">
            {choices.map((choice) => {
              const usage = choice.agent.usage;
              const session = usage
                ? agentLendUsageWindow(
                    `${choice.key}:5h`,
                    "session",
                    "5h",
                    usage.fiveHourPct,
                    usage.fiveHourResetsAt,
                  )
                : null;
              const weekly = usage
                ? agentLendUsageWindow(
                    `${choice.key}:wk`,
                    "weekly",
                    "Weekly",
                    usage.weeklyPct,
                    usage.weeklyResetsAt,
                  )
                : null;
              const modelsWithUsage = choice.models.filter(
                (model) => model.fiveHourPct !== null || model.weeklyPct !== null,
              );
              const color = barColor(choice.driverKind);
              const resetsIn = session ? formatResetsIn(session, props.now, m) : null;
              const weeklyResetsIn = weekly ? formatResetsIn(weekly, props.now, m) : null;
              return (
                <li
                  key={choice.key}
                  data-agent-lend-peer-usage-agent={choice.key}
                  className="flex flex-col gap-1"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <ProviderInstanceIcon
                      driverKind={choice.driverKind}
                      displayName={choice.label}
                      className="size-3.5 shrink-0"
                      iconClassName="size-3.5"
                    />
                    <span className="min-w-0 truncate text-xs font-medium text-foreground">
                      {choice.label}
                    </span>
                  </div>
                  {session || weekly ? (
                    <div className="flex flex-col gap-1 pl-5 text-xs tabular-nums">
                      {session ? (
                        <div className="flex flex-col gap-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-muted-foreground">5h</span>
                            <span className="font-medium text-foreground">
                              {Math.round(session.usedPercent)}%
                            </span>
                          </div>
                          <div
                            role="img"
                            aria-label={gt`${{ used: Math.round(session.usedPercent) }}% of 5h used`}
                            className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted"
                          >
                            <span
                              className="absolute inset-y-0 left-0 rounded-full"
                              style={{ width: `${session.usedPercent}%`, backgroundColor: color }}
                            />
                          </div>
                          {resetsIn ? (
                            <span className="truncate text-2xs text-muted-foreground">
                              {resetsIn}
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                      {weekly ? (
                        <div className="flex flex-col gap-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-muted-foreground">
                              <T>Weekly</T>
                            </span>
                            <span className="font-medium text-foreground">
                              {Math.round(weekly.usedPercent)}%
                            </span>
                          </div>
                          <div
                            role="img"
                            aria-label={gt`${{ used: Math.round(weekly.usedPercent) }}% of weekly used`}
                            className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted"
                          >
                            <span
                              className="absolute inset-y-0 left-0 rounded-full"
                              style={{ width: `${weekly.usedPercent}%`, backgroundColor: color }}
                            />
                          </div>
                          {weeklyResetsIn ? (
                            <span className="truncate text-2xs text-muted-foreground">
                              {weeklyResetsIn}
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : modelsWithUsage.length > 0 ? (
                    <div className="flex flex-col gap-0.5 pl-5 text-xs text-muted-foreground tabular-nums">
                      {modelsWithUsage.map((model) => (
                        <div key={model.id} className="flex items-center justify-between gap-2">
                          <span className="min-w-0 truncate">{model.label ?? model.id}</span>
                          <span className="shrink-0 text-foreground">
                            {model.fiveHourPct !== null
                              ? `${Math.round(model.fiveHourPct)}%`
                              : model.weeklyPct !== null
                                ? `${Math.round(model.weeklyPct)}%`
                                : ""}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : usage !== null ? (
                    <span className="pl-5 text-xs text-muted-foreground">
                      <T>Awaiting fresh usage</T>
                    </span>
                  ) : choice.disabled !== null ? (
                    <span className="truncate pl-5 text-xs text-muted-foreground">
                      {choice.disabled.detail ??
                        (choice.disabled.kind === "notProxy"
                          ? gt`Not available in proxy mode`
                          : gt`Unavailable`)}
                    </span>
                  ) : !choice.subscription ? (
                    <span className="pl-5 text-xs text-muted-foreground">
                      <T>Pay-per-use (USD)</T>
                    </span>
                  ) : (
                    <span className="pl-5 text-xs text-muted-foreground">
                      <T>No usage data</T>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

export interface AgentLendPickerPaneViewProps extends AgentLendPickerPaneProps {
  readonly loading: boolean;
  readonly installed: boolean;
  readonly refreshing: boolean;
  readonly leases: ReadonlyArray<AgentLendBorrowedLease>;
  readonly friends: ReadonlyArray<AgentLendFriend>;
  /** Drivers with no CLI on this machine; their agents cannot be borrowed yet. */
  readonly missingDrivers?: ReadonlyArray<string>;
  readonly nicknames?: Readonly<Record<string, string>>;
  readonly releasingLeaseIds?: ReadonlySet<string>;
  readonly onReleaseLease: ((lease: AgentLendBorrowedLease) => void) | undefined;
  readonly onRefresh: (() => void) | undefined;
  readonly onRequest: ((target: AgentLendRequestTarget) => void) | undefined;
}

export function AgentLendPickerPaneView({
  searchInputRef,
  ...props
}: AgentLendPickerPaneViewProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [expandedPeerIds, setExpandedPeerIds] = useState<ReadonlySet<string>>(new Set());
  const [collapsedLeaseIds, setCollapsedLeaseIds] = useState<ReadonlySet<string>>(new Set());
  const [expandedLeaseIds, setExpandedLeaseIds] = useState<ReadonlySet<string>>(new Set());
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);

  const openSettings = () => {
    props.onRequestClose?.();
    void navigate({ to: SETTINGS_ROUTE });
  };

  const leases = props.leases.filter((lease) =>
    agentLendLeaseMatches(lease, query, props.nicknames),
  );
  const friendMatches = props.friends.flatMap((friend) => {
    const match = agentLendFriendMatches(friend, query, props.nicknames);
    return match.friend ? [{ friend, choiceKeys: match.choiceKeys }] : [];
  });
  const isSearching = query.trim().length > 0;
  const hasAnything = props.leases.length > 0 || props.friends.length > 0;

  const defaultModelFor = (lease: AgentLendBorrowedLease): string | null => {
    if (lease.model) return lease.model;
    const options = props.modelOptionsByInstance.get(lease.instanceId) ?? [];
    return (
      options.find((option) => option.isDefault)?.slug ??
      options[0]?.slug ??
      lease.allowedModels[0] ??
      null
    );
  };

  const modelsForLease = (lease: AgentLendBorrowedLease): ReadonlyArray<ModelEsque> => {
    const rawOptions = props.modelOptionsByInstance.get(lease.instanceId) ?? [];
    const allowed = lease.allowedModels.length > 0 ? new Set(lease.allowedModels) : null;
    const base =
      rawOptions.length > 0
        ? rawOptions.filter((option) => allowed === null || allowed.has(option.slug))
        : lease.allowedModels.map((slug) => ({ slug, name: slug }));
    const q = query.trim().toLocaleLowerCase();
    if (!q) return base;
    const matching = base.filter(
      (option) =>
        option.name.toLocaleLowerCase().includes(q) || option.slug.toLocaleLowerCase().includes(q),
    );
    return matching.length > 0 ? matching : base;
  };

  const toggleLeaseExpanded = (leaseId: string, currentlyExpanded: boolean) => {
    if (currentlyExpanded) {
      setExpandedLeaseIds((prev) => {
        const next = new Set(prev);
        next.delete(leaseId);
        return next;
      });
      setCollapsedLeaseIds((prev) => new Set(prev).add(leaseId));
    } else {
      setCollapsedLeaseIds((prev) => {
        const next = new Set(prev);
        next.delete(leaseId);
        return next;
      });
      setExpandedLeaseIds((prev) => new Set(prev).add(leaseId));
    }
  };

  const lockedReason = (driverKind: ProviderDriverKind) =>
    props.missingDrivers?.includes(driverKind)
      ? gt`Install ${{ agent: agentLendCliName(driverKind) }} on this computer to borrow it`
      : props.lockedProvider !== null && props.lockedProvider !== driverKind
        ? gt`Start a new thread to switch to this agent.`
        : null;

  const toggleFriend = (peerId: string) => {
    const willExpand = !expandedPeerIds.has(peerId);
    const next = new Set(expandedPeerIds);
    if (willExpand) {
      next.add(peerId);
      props.onSelectPeer?.(peerId);
    } else {
      next.delete(peerId);
      if (props.selectedPeerId === peerId) {
        const remaining = [...next];
        props.onSelectPeer?.(remaining.at(-1) ?? null);
      }
    }
    setExpandedPeerIds(next);
  };

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (
      (event.key === "ArrowLeft" && !event.shiftKey && query.length === 0) ||
      (event.key === "Tab" && event.shiftKey)
    ) {
      if (props.onFocusRail) {
        event.preventDefault();
        event.stopPropagation();
        props.onFocusRail();
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      props.onRequestClose?.();
      return;
    }
    // Keep typing out of the composer behind the picker.
    event.stopPropagation();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-agent-lend-picker-pane="true">
      <div className="flex shrink-0 items-center gap-1 border-b border-border/70 p-1.5">
        <Input
          ref={searchInputRef}
          type="search"
          size="sm"
          className="min-w-0 flex-1"
          placeholder={gt`Search friends, agents, models...`}
          aria-label={gt`Search Agent-Lend`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onSearchKeyDown}
        />
        {props.onRefresh ? (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={gt`Refresh friends`}
            disabled={props.refreshing}
            onClick={props.onRefresh}
          >
            <RefreshIcon refreshing={props.refreshing} />
          </Button>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
        {props.loading ? (
          <p className="px-2 py-6 text-center text-xs text-muted-foreground">
            <T>Loading Agent-Lend...</T>
          </p>
        ) : !props.installed || !hasAnything ? (
          <Empty size="compact">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <AgentLendIcon />
              </EmptyMedia>
              <EmptyTitle>
                {props.installed ? <T>No friends paired yet</T> : <T>Borrow a friend's agent</T>}
              </EmptyTitle>
              <EmptyDescription>
                {props.installed ? (
                  <T>Pair with a friend to borrow their Claude, Codex or OpenCode quota.</T>
                ) : (
                  <T>Install Agent-Lend to borrow coding-agent quota from friends you trust.</T>
                )}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button size="sm" onClick={openSettings}>
                <T>Set up Agent-Lend in Settings</T>
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <>
            {leases.length > 0 ? (
              <section aria-label={gt`Active borrowed leases`} className="mb-2">
                <h3 className="px-2 pt-1 pb-1 text-xs font-medium text-muted-foreground">
                  <T>Active leases</T>
                </h3>
                <ul className="flex flex-col gap-0.5">
                  {leases.map((lease) => {
                    const model = defaultModelFor(lease);
                    const leaseModels = modelsForLease(lease);
                    const selected = lease.instanceId === props.activeInstanceId;
                    const expanded =
                      leaseModels.length > 0 &&
                      !collapsedLeaseIds.has(lease.leaseId) &&
                      (selected || expandedLeaseIds.has(lease.leaseId) || isSearching);
                    const disabledReason =
                      lease.state === "awaiting_approval"
                        ? gt`Waiting for approval`
                        : (lockedReason(lease.driver) ??
                          (model
                            ? props.getModelDisabledReason?.(lease.instanceId, model)
                            : null) ??
                          null);
                    return (
                      <LeaseRow
                        key={lease.leaseId}
                        lease={lease}
                        peerDisplayName={agentLendPeerDisplayName(lease.peerName, props.nicknames)}
                        now={now}
                        selected={selected}
                        activeModel={selected ? (props.activeModel ?? null) : null}
                        models={leaseModels}
                        expanded={expanded}
                        disabledReason={disabledReason}
                        getModelDisabledReason={props.getModelDisabledReason}
                        releasing={props.releasingLeaseIds?.has(lease.leaseId) ?? false}
                        onSelect={() => {
                          if (disabledReason || !model) return;
                          props.onSelectPeer?.(null);
                          if (selected && leaseModels.length > 0) {
                            toggleLeaseExpanded(lease.leaseId, expanded);
                            return;
                          }
                          props.onInstanceModelChange(lease.instanceId, model);
                        }}
                        onSelectModel={(slug) => {
                          if (disabledReason) return;
                          if (props.getModelDisabledReason?.(lease.instanceId, slug)) return;
                          props.onSelectPeer?.(null);
                          props.onInstanceModelChange(lease.instanceId, slug);
                        }}
                        onRelease={
                          props.onReleaseLease ? () => props.onReleaseLease?.(lease) : undefined
                        }
                      />
                    );
                  })}
                </ul>
              </section>
            ) : null}

            <section aria-label={gt`Paired friends`}>
              <h3 className="px-2 pt-1 pb-1 text-xs font-medium text-muted-foreground">
                <T>Friends</T>
              </h3>
              {friendMatches.length === 0 ? (
                <p className="px-2 py-3 text-xs text-muted-foreground">
                  {isSearching ? <T>No matches</T> : <T>No friends are lending right now.</T>}
                </p>
              ) : (
                <ul className="flex flex-col gap-0.5">
                  {friendMatches.map(({ friend, choiceKeys }) => (
                    <FriendRow
                      key={friend.peer.id}
                      friend={friend}
                      nickname={resolveAgentLendPeerNickname(friend.peer.name, props.nicknames)}
                      refreshing={props.refreshing}
                      selected={props.selectedPeerId === friend.peer.id}
                      expanded={
                        expandedPeerIds.has(friend.peer.id) ||
                        (choiceKeys !== null && choiceKeys.size > 0)
                      }
                      visibleChoiceKeys={choiceKeys}
                      lockedReason={lockedReason}
                      onToggle={() => toggleFriend(friend.peer.id)}
                      onRequest={props.onRequest}
                    />
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </div>

      {props.installed && hasAnything ? (
        <div className="shrink-0 border-t border-border/70 px-3 py-2 text-xs">
          <InlineButton onClick={openSettings}>
            <T>Manage peers & lending in Settings →</T>
          </InlineButton>
        </div>
      ) : null}
    </div>
  );
}

function LeaseRow(props: {
  readonly lease: AgentLendBorrowedLease;
  readonly peerDisplayName: string;
  readonly now: number;
  readonly selected: boolean;
  readonly activeModel: string | null;
  readonly models: ReadonlyArray<ModelEsque>;
  readonly expanded: boolean;
  readonly disabledReason: string | null;
  readonly getModelDisabledReason?:
    | ((instanceId: ProviderInstanceId, model: string) => string | null)
    | undefined;
  readonly releasing: boolean;
  readonly onSelect: () => void;
  readonly onSelectModel: (slug: string) => void;
  readonly onRelease: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { lease } = props;
  const agentLabel = agentLendAgentLabel(lease.agent, lease.provider);
  const spend = agentLendLeaseSpend(lease);
  const leftMs = msUntil(lease.expiresAt, props.now);
  const timeLeft = leftMs === null ? null : gt`${{ duration: formatDuration(leftMs, m) }} left`;
  const usage = [spend, timeLeft].filter(Boolean).join(" · ");
  const hasModels = props.models.length > 0 && props.disabledReason === null;
  return (
    <li data-agent-lend-lease={lease.leaseId}>
      <div className="group flex items-center gap-1 rounded-md hover:bg-accent/60">
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-60"
          aria-pressed={props.selected}
          aria-expanded={hasModels ? props.expanded : undefined}
          aria-label={gt`${{ agent: agentLabel }} from ${{ friend: props.peerDisplayName }}`}
          disabled={props.disabledReason !== null}
          onClick={props.onSelect}
        >
          <ProviderInstanceIcon
            driverKind={lease.driver}
            displayName={agentLabel}
            className="size-5 shrink-0"
            iconClassName="size-4"
          />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 items-center gap-1.5 text-sm leading-snug">
              <span className="truncate font-medium">{agentLabel}</span>
              <span className="truncate text-xs text-muted-foreground">
                {props.peerDisplayName}
              </span>
            </span>
            {props.disabledReason ? (
              <span className="truncate text-xs text-muted-foreground">{props.disabledReason}</span>
            ) : usage ? (
              <span className="truncate text-xs text-muted-foreground tabular-nums">{usage}</span>
            ) : null}
            {lease.state === "paused" && lease.pauseReason ? (
              <span className="truncate text-xs text-muted-foreground">{lease.pauseReason}</span>
            ) : null}
          </span>
          {lease.state === "paused" ? (
            <Badge variant="warning" size="sm">
              <T context="a borrowed lease that cannot run right now">Paused</T>
            </Badge>
          ) : lease.state === "awaiting_approval" ? (
            <Badge variant="outline" size="sm">
              <T context="a lease request the lender has not answered">Waiting</T>
            </Badge>
          ) : null}
          {hasModels ? (
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground transition-transform",
                props.expanded && "rotate-90",
              )}
            />
          ) : props.selected ? (
            <CheckIcon className="size-4 shrink-0" aria-hidden />
          ) : null}
        </button>
        {props.onRelease ? (
          <Button
            variant="ghost"
            size="xs"
            disabled={props.releasing}
            aria-label={gt`Release lease from ${{ friend: props.peerDisplayName }}`}
            onClick={props.onRelease}
          >
            {props.releasing ? <T>Releasing...</T> : <T>Release</T>}
          </Button>
        ) : null}
      </div>
      {hasModels && props.expanded ? (
        <ul
          className="mt-0.5 mb-1 ml-4 flex flex-col gap-0.5 border-l border-border/70 pl-2"
          data-agent-lend-lease-models={lease.leaseId}
        >
          {props.models.map((option) => {
            const optionDisabled =
              props.getModelDisabledReason?.(lease.instanceId, option.slug) ?? null;
            const optionSelected = props.selected && props.activeModel === option.slug;
            return (
              <li key={option.slug}>
                <button
                  type="button"
                  disabled={optionDisabled !== null}
                  aria-pressed={optionSelected}
                  className={cn(
                    "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-xs outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-60",
                    optionSelected ? "bg-accent/50 font-medium text-foreground" : "text-foreground",
                  )}
                  onClick={() => props.onSelectModel(option.slug)}
                >
                  <span className="min-w-0 flex-1 truncate">{getDisplayModelName(option)}</span>
                  {optionSelected ? <CheckIcon className="size-3.5 shrink-0" aria-hidden /> : null}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </li>
  );
}

function FriendRow(props: {
  readonly friend: AgentLendFriend;
  readonly nickname: string | null;
  readonly refreshing: boolean;
  readonly selected: boolean;
  readonly expanded: boolean;
  readonly visibleChoiceKeys: ReadonlySet<string> | null;
  readonly lockedReason: (driverKind: ProviderDriverKind) => string | null;
  readonly onToggle: () => void;
  readonly onRequest: ((target: AgentLendRequestTarget) => void) | undefined;
}) {
  const { friend } = props;
  const online = friend.catalog?.online ?? false;
  const listFailed =
    online && (friend.catalog?.agents.length ?? 0) === 0 && Boolean(friend.catalog?.error);
  const choices = agentLendAgentChoices(friend.catalog?.agents ?? []).filter(
    (choice) => props.visibleChoiceKeys === null || props.visibleChoiceKeys.has(choice.key),
  );
  return (
    <li data-agent-lend-friend={friend.peer.id}>
      <button
        type="button"
        className={cn(
          "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          props.selected && "bg-accent/50",
        )}
        aria-expanded={props.expanded}
        onClick={props.onToggle}
      >
        <span
          aria-hidden
          className={cn(
            "size-2 shrink-0 rounded-full",
            online ? "bg-success" : "bg-muted-foreground/40",
          )}
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-1.5 text-sm leading-snug">
            <span className="truncate font-medium">{props.nickname ?? friend.peer.name}</span>
            {props.nickname ? (
              <span className="truncate text-xs text-muted-foreground">{friend.peer.name}</span>
            ) : null}
            {online ? (
              <span className="sr-only">
                <T>Online</T>
              </span>
            ) : null}
          </span>
          {!online ? (
            <span className="text-xs text-muted-foreground">
              {friend.catalog === null && props.refreshing ? (
                <T>Checking...</T>
              ) : (
                <T context="a friend's machine cannot be reached">Offline</T>
              )}
            </span>
          ) : null}
        </span>
        <ChevronRightIcon
          aria-hidden
          className={cn("size-4 shrink-0 transition-transform", props.expanded && "rotate-90")}
        />
      </button>
      {props.expanded ? (
        <ul className="mt-0.5 mb-1 ml-4 flex flex-col gap-0.5 border-l border-border/70 pl-2">
          {choices.length === 0 ? (
            <li className="px-2 py-1 text-xs text-muted-foreground">
              {!online ? (
                <T>Reconnect to see their agents.</T>
              ) : listFailed ? (
                props.refreshing ? (
                  <T>Checking...</T>
                ) : (
                  <T>Couldn't load their agents yet. Refresh to try again.</T>
                )
              ) : (
                <T>Nothing to lend right now.</T>
              )}
            </li>
          ) : (
            choices.map((choice) => (
              <AgentChoiceRow
                key={choice.key}
                choice={choice}
                friend={friend}
                friendDisplayName={props.nickname ?? friend.peer.name}
                online={online}
                lockedReason={props.lockedReason(choice.driverKind)}
                onRequest={props.onRequest}
              />
            ))
          )}
        </ul>
      ) : null}
    </li>
  );
}

function AgentChoiceRow(props: {
  readonly choice: AgentLendAgentChoice;
  readonly friend: AgentLendFriend;
  readonly friendDisplayName: string;
  readonly online: boolean;
  readonly lockedReason: string | null;
  readonly onRequest: ((target: AgentLendRequestTarget) => void) | undefined;
}) {
  const gt = useGT();
  const { choice } = props;
  const lenderReason =
    choice.disabled === null
      ? null
      : (choice.disabled.detail ??
        (choice.disabled.kind === "notProxy" ? gt`Not available in proxy mode` : gt`Unavailable`));
  const disabledReason =
    lenderReason ??
    props.lockedReason ??
    (props.online ? null : gt`Offline`) ??
    (props.onRequest ? null : gt`Unavailable`);
  const request = (model: AgentLendLendableModel | null) => {
    if (disabledReason) return;
    props.onRequest?.({ friend: props.friend, choice, model: model?.id ?? null });
  };
  return (
    <li data-agent-lend-agent={choice.key}>
      <button
        type="button"
        className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-60"
        disabled={disabledReason !== null}
        aria-label={gt`Request ${{ agent: choice.label }} from ${{ friend: props.friendDisplayName }}`}
        onClick={() => request(null)}
      >
        <ProviderInstanceIcon
          driverKind={choice.driverKind}
          displayName={choice.label}
          className="size-4 shrink-0"
          iconClassName="size-3.5"
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm leading-snug">{choice.label}</span>
          {disabledReason ? (
            <span className="truncate text-xs text-muted-foreground">{disabledReason}</span>
          ) : null}
        </span>
      </button>
      {choice.models.length > 0 && disabledReason === null ? (
        <ul className="ml-6 flex flex-col">
          {choice.models.map((model) => (
            <li key={model.id}>
              <button
                type="button"
                className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-0.5 text-left text-xs text-muted-foreground outline-none hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                aria-label={gt`Request ${{ model: model.label ?? model.id }} from ${{ friend: props.friendDisplayName }}`}
                onClick={() => request(model)}
              >
                <span className="min-w-0 flex-1 truncate">{model.label ?? model.id}</span>
                {model.fiveHourPct !== null ? (
                  <span className="shrink-0 tabular-nums">
                    {gt`5h ${{ used: Math.round(model.fiveHourPct) }}%`}
                  </span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}
