import type {
  AgentLendBorrowedLeaseRecord,
  AgentLendDoctorCheck,
  AgentLendLenderConfig,
  AgentLendLentLease,
  AgentLendOverview,
  AgentLendPeer,
  AgentLendPendingApproval,
  AgentLendUpdateConfigInput,
} from "@t3tools/contracts/agentLend";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { ChevronDownIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useContext, useEffect, useState, type ReactNode } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useNowSecond } from "../../hooks/useNowSecond";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { agentLendEnvironment } from "../../state/agentLend";
import type { AgentLendState } from "@t3tools/client-runtime/state/agent-lend";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { SettingsGroup } from "../settings/SettingsGroup";
import { SettingsRow, SettingsSection, useSettingsSearchTarget } from "../settings/settingsLayout";
import { useSearchableSetting } from "../settings/settingsSearch";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { RefreshIcon } from "../ui/refresh-icon";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AgentLendCommandsProvider,
  useAgentLendAtomCommands,
  useAgentLendCommands,
} from "./AgentLendCommands";
import { AgentLendIcon } from "./AgentLendIcon";
import {
  AgentLendCreateInviteButton,
  AgentLendJoinPeerButton,
  useAgentLendPairingToast,
} from "./AgentLendPairingDialogs";
import { AgentLendPeerTrustDialog } from "./AgentLendPeerTrustDialog";
import { agentLendPeerDisplayName, resolveAgentLendPeerNickname } from "./agentLendPicker.logic";
import {
  AGENT_LEND_OPENCODE_PROVIDERS,
  type AgentLendPeerGroup,
  agentLendListStatus,
  commandFailureMessage,
  formatCountdown,
  formatOptionalNumber,
  groupAgentLendPeers,
  isActiveUnexpiredLease,
  mergeBorrowedLeases,
  parseOptionalNumber,
  remainingMsUntil,
  usageFraction,
} from "./AgentLendSettingsDetail.logic";

const OVERVIEW_POLL_MS = 15_000;

/** Brand names for the OpenCode providers a lease may bill. */
const OPENCODE_PROVIDER_LABELS: Record<(typeof AGENT_LEND_OPENCODE_PROVIDERS)[number], string> = {
  openrouter: "OpenRouter",
  anthropic: "Anthropic",
  openai: "OpenAI",
  deepseek: "DeepSeek",
  opencode: "OpenCode Zen",
};
const NO_INPUT = {} as const;

/** The live feed's state for an environment, or null until its first snapshot. */
function useAgentLendLiveState(environmentId: EnvironmentId): AgentLendState | null {
  return AsyncResult.getOrElse(useAtomValue(agentLendEnvironment.state(environmentId)), () => null);
}

/** The freshest overview: the query (refreshed after every command), else the feed's snapshot. */
function useAgentLendOverview(environmentId: EnvironmentId): AgentLendOverview | null {
  const queried = AsyncResult.getOrElse(
    useAtomValue(agentLendEnvironment.overview({ environmentId, input: NO_INPUT })),
    () => null,
  );
  const live = useAgentLendLiveState(environmentId);
  return queried ?? live?.overview ?? null;
}

/** The Agent-Lend entry in the provider list, right under Add provider. */
export function AgentLendProviderListRow({
  environmentId,
  selected,
  readOnly,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly selected: boolean;
  readonly readOnly: boolean;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const overview = useAgentLendOverview(environmentId);
  const status = agentLendListStatus(overview, 0);
  const updateConfig = useAtomCommand(agentLendEnvironment.updateConfig, {
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);
  const lenderConfig = overview?.lenderConfig ?? null;

  let subtitle: string;
  let dot: "ok" | "warn" | "off" = "off";
  switch (status.kind) {
    case "loading":
      subtitle = gt`Checking…`;
      break;
    case "not-installed":
      subtitle = gt`Not installed`;
      break;
    case "not-initialized":
      subtitle = gt`Installed · Not set up`;
      dot = "warn";
      break;
    case "ready":
      subtitle = status.daemonRunning ? gt`Running` : gt`Stopped`;
      dot = status.daemonRunning ? "ok" : "warn";
      break;
  }

  const setLending = async (enabled: boolean) => {
    setSaving(true);
    const result = await updateConfig({ environmentId, input: { lender: { enabled } } });
    setSaving(false);
    registry.refresh(agentLendEnvironment.overview({ environmentId, input: NO_INPUT }));
    const failure = commandFailureMessage(result, gt`Agent-Lend did not finish the request.`);
    if (failure !== null) {
      toastManager.add({
        type: "error",
        title: gt`Could not update lending settings`,
        description: failure,
      });
    }
  };

  return (
    <div
      data-slot="settings-row"
      data-agent-lend-row
      className={cn(
        "group relative flex w-56 shrink-0 items-center gap-2 rounded-lg px-2 py-1.5 transition-colors @min-[48rem]/providers:w-full",
        selected
          ? "bg-foreground/[0.06] forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
          : "hover:bg-muted/25",
      )}
    >
      <button
        type="button"
        className="absolute inset-0 cursor-pointer rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={onSelect}
        aria-label={gt`Select Agent-Lend`}
        aria-pressed={selected}
      />
      <span className="pointer-events-none flex w-8 shrink-0 justify-center">
        <AgentLendIcon className="size-4 text-foreground" />
      </span>
      <span className="pointer-events-none min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">
            <T>Agent-Lend</T>
          </span>
          {overview?.installed && overview.version ? (
            <code className="max-w-24 shrink-0 truncate text-xs text-muted-foreground">
              {overview.version}
            </code>
          ) : null}
        </span>
        <span className="mt-0.5 flex items-center gap-1.5 text-xs leading-normal text-muted-foreground/80">
          <span
            aria-hidden
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              dot === "ok" && "bg-success",
              dot === "warn" && "bg-warning",
              dot === "off" && "bg-muted-foreground/40",
            )}
          />
          <span className="truncate" aria-live="polite">
            {subtitle}
          </span>
        </span>
      </span>
      {lenderConfig !== null ? (
        <span className="pointer-events-none relative flex h-5 shrink-0 items-center *:pointer-events-auto">
          <Switch
            checked={lenderConfig.enabled}
            disabled={readOnly || saving}
            aria-label={gt`Lend to paired friends`}
            onCheckedChange={(checked) => void setLending(Boolean(checked))}
          />
        </span>
      ) : null}
    </div>
  );
}

/** Runs one command at a time and reports its outcome as a toast. */
function useBusyAction() {
  const gt = useGT();
  const [busy, setBusy] = useState<string | null>(null);
  const run = async <A, E>(
    key: string,
    execute: () => Promise<AtomCommandResult<A, E>>,
    messages: { readonly success?: string; readonly failureTitle: string },
  ): Promise<boolean> => {
    setBusy(key);
    const result = await execute();
    setBusy(null);
    const failure = commandFailureMessage(result, gt`Agent-Lend did not finish the request.`);
    if (failure !== null) {
      toastManager.add({ type: "error", title: messages.failureTitle, description: failure });
      return false;
    }
    if (result._tag === "Success" && messages.success !== undefined) {
      toastManager.add({ type: "success", title: messages.success });
    }
    return result._tag === "Success";
  };
  return { busy, run };
}

/** The Agent-Lend control center for one environment, wired to its live agent-lend state. */
export function AgentLendSettingsDetail({
  environmentId,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
}) {
  const registry = useContext(RegistryContext);
  const overview = useAgentLendOverview(environmentId);
  const live = useAgentLendLiveState(environmentId);
  const commands = useAgentLendAtomCommands(() =>
    registry.refresh(agentLendEnvironment.overview({ environmentId, input: NO_INPUT })),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the agent-lend daemon (outside React) so live lease usage stays current while open
  useEffect(() => {
    const timer = setInterval(
      () => registry.refresh(agentLendEnvironment.overview({ environmentId, input: NO_INPUT })),
      OVERVIEW_POLL_MS,
    );
    return () => clearInterval(timer);
  }, [registry, environmentId]);

  return (
    <AgentLendCommandsProvider commands={commands}>
      <AgentLendControlCenter
        environmentId={environmentId}
        overview={overview}
        live={live}
        readOnly={readOnly}
      />
    </AgentLendCommandsProvider>
  );
}

/** The control center itself; agent-lend's state comes in and commands come from context. */
export function AgentLendControlCenter({
  environmentId,
  overview,
  live,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: AgentLendOverview | null;
  readonly live: Pick<AgentLendState, "activeLeases" | "pendingApprovals"> | null;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { installCli, init, refresh } = useAgentLendCommands();
  const { busy, run } = useBusyAction();
  const targetRef = useSettingsSearchTarget<HTMLDivElement>(searchableSetting("agent-lend").id);

  const header = (
    <div className="flex items-center gap-2 px-3 sm:px-4">
      <AgentLendIcon className="size-5 shrink-0" />
      <h2 className="text-base font-semibold text-foreground">
        <T>Agent-Lend</T>
      </h2>
      {overview?.version ? (
        <code className="truncate text-xs text-muted-foreground">{overview.version}</code>
      ) : null}
      <Button
        size="xs"
        variant="ghost-muted"
        className="ms-auto"
        onClick={refresh}
        aria-label={gt`Refresh Agent-Lend status`}
      >
        <RefreshIcon refreshing={false} />
      </Button>
    </div>
  );

  if (overview === null) {
    return (
      <div
        ref={targetRef}
        tabIndex={-1}
        id={searchableSetting("agent-lend").id}
        className="space-y-4"
        data-agent-lend-detail
      >
        {header}
        <p className="px-3 text-sm text-muted-foreground sm:px-4" aria-live="polite">
          <T>Reading Agent-Lend status…</T>
        </p>
      </div>
    );
  }

  if (!overview.installed) {
    return (
      <div
        ref={targetRef}
        tabIndex={-1}
        id={searchableSetting("agent-lend").id}
        className="space-y-4"
        data-agent-lend-detail
      >
        {header}
        <SettingsSection title={gt`Set up`} variant="plain">
          <SettingsGroup>
            <SettingsRow
              title={gt`Install agent-lend`}
              description={gt`Agent-Lend lets paired friends borrow an idle coding-agent subscription, and lets you borrow theirs, with limits you control. Install the agent-lend CLI on this machine to start; no terminal needed.`}
              control={
                <Button
                  size="sm"
                  disabled={readOnly || busy !== null}
                  aria-busy={busy === "install"}
                  onClick={() =>
                    void run("install", () => installCli({ environmentId, input: NO_INPUT }), {
                      success: gt`agent-lend installed`,
                      failureTitle: gt`Could not install agent-lend`,
                    })
                  }
                >
                  {busy === "install" ? <T>Installing…</T> : <T>Install agent-lend</T>}
                </Button>
              }
            />
          </SettingsGroup>
        </SettingsSection>
      </div>
    );
  }

  const borrowed = mergeBorrowedLeases(live?.activeLeases ?? [], overview.borrowedLeaseBook);
  const pendingApprovals = live?.pendingApprovals ?? overview.pendingApprovals;

  return (
    <div
      ref={targetRef}
      tabIndex={-1}
      id={searchableSetting("agent-lend").id}
      className="space-y-6"
      data-agent-lend-detail
    >
      {header}
      {overview.lenderConfig === null ? (
        <SettingsSection title={gt`Set up`} variant="plain">
          <SettingsGroup>
            <SettingsRow
              title={gt`Initialize Agent-Lend`}
              description={gt`Create this machine's identity and lending settings. You can change every limit afterwards.`}
              control={
                <Button
                  size="sm"
                  disabled={readOnly || busy !== null}
                  aria-busy={busy === "init"}
                  onClick={() =>
                    void run("init", () => init({ environmentId, input: { lend: true } }), {
                      success: gt`Agent-Lend is ready`,
                      failureTitle: gt`Could not initialize Agent-Lend`,
                    })
                  }
                >
                  {busy === "init" ? <T>Initializing…</T> : <T>Initialize Agent-Lend</T>}
                </Button>
              }
            />
          </SettingsGroup>
        </SettingsSection>
      ) : null}

      <DaemonSection environmentId={environmentId} overview={overview} readOnly={readOnly} />

      {pendingApprovals.length > 0 ? (
        <ApprovalsSection
          environmentId={environmentId}
          approvals={pendingApprovals}
          readOnly={readOnly}
        />
      ) : null}

      <PeersSection environmentId={environmentId} peers={overview.peers} readOnly={readOnly} />

      <LeasesSection
        environmentId={environmentId}
        lent={overview.activeLeases}
        borrowed={borrowed}
        readOnly={readOnly}
      />

      {overview.lenderConfig !== null ? (
        <LendingPolicySection
          key={`${environmentId}:policy`}
          environmentId={environmentId}
          config={overview.lenderConfig}
          readOnly={readOnly}
        />
      ) : null}
    </div>
  );
}

/** `f674c9a3…546092bc`: enough of a fingerprint to compare by eye. */
function shortFingerprint(pin: string): string {
  const hex = pin.replace(/^sha256:/, "");
  return hex.length > 20 ? `${hex.slice(0, 8)}…${hex.slice(-8)}` : hex;
}

function CopyValue({
  value,
  display,
  label,
}: {
  readonly value: string;
  /** What to show when the full value is too long; Copy still copies `value`. */
  readonly display?: string;
  readonly label: string;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: () => toastManager.add({ type: "error", title: gt`Could not copy` }),
  });
  return (
    <span className="flex min-w-0 items-center gap-2">
      <code className="min-w-0 truncate text-xs text-muted-foreground">{display ?? value}</code>
      <Button
        size="xs"
        variant="ghost-muted"
        aria-label={gt`Copy ${{ label }}`}
        onClick={() => copyToClipboard(value, undefined)}
      >
        {isCopied ? <T>Copied</T> : <T>Copy</T>}
      </Button>
    </span>
  );
}

function DaemonSection({
  environmentId,
  overview,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: AgentLendOverview;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const { controlDaemon, refresh } = useAgentLendCommands();
  const { busy, run } = useBusyAction();
  const daemon = overview.daemon;
  const running = daemon?.running === true;
  const disabled = readOnly || busy !== null;

  const control = (action: "start" | "stop" | "restart" | "install" | "uninstall") => {
    const titles = {
      start: gt`Could not start the daemon`,
      stop: gt`Could not stop the daemon`,
      restart: gt`Could not restart the daemon`,
      install: gt`Could not turn on start at login`,
      uninstall: gt`Could not turn off start at login`,
    } as const;
    const successes = {
      start: gt`Daemon started`,
      stop: gt`Daemon stopped`,
      restart: gt`Daemon restarted`,
      install: gt`Agent-Lend now starts at login`,
      uninstall: gt`Agent-Lend no longer starts at login`,
    } as const;
    void run(action, () => controlDaemon({ environmentId, input: { action } }), {
      success: successes[action],
      failureTitle: titles[action],
    });
  };

  const failingChecks = overview.doctor.filter((check) => check.status !== "ok").length;

  return (
    <SettingsSection title={gt`Daemon`} variant="plain">
      <SettingsGroup>
        <SettingsRow
          title={
            <span className="inline-flex items-center gap-2">
              <T>Status</T>
              {running ? (
                <Badge variant="success" size="sm">
                  <T>Running</T>
                </Badge>
              ) : (
                <Badge variant="warning" size="sm">
                  <T>Stopped</T>
                </Badge>
              )}
            </span>
          }
          description={
            daemon?.error ??
            (running
              ? gt`Friends can reach this machine while the daemon runs.`
              : gt`Start the daemon so friends can borrow from you and leases keep working.`)
          }
          control={
            <div className="flex shrink-0 items-center gap-1.5">
              {running ? (
                <>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={disabled}
                    aria-busy={busy === "restart"}
                    onClick={() => control("restart")}
                  >
                    {busy === "restart" ? <T>Restarting…</T> : <T>Restart</T>}
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={disabled}
                    aria-busy={busy === "stop"}
                    onClick={() => control("stop")}
                  >
                    {busy === "stop" ? <T>Stopping…</T> : <T>Stop</T>}
                  </Button>
                </>
              ) : (
                <Button
                  size="xs"
                  disabled={disabled}
                  aria-busy={busy === "start"}
                  onClick={() => control("start")}
                >
                  {busy === "start" ? <T>Starting…</T> : <T>Start</T>}
                </Button>
              )}
            </div>
          }
        />
        <SettingsRow
          title={gt`Start automatically at login`}
          description={gt`Installs the daemon as a login service so lending survives restarts.`}
          control={
            <Switch
              checked={daemon?.serviceInstalled === true}
              disabled={disabled}
              aria-label={gt`Start Agent-Lend automatically at login`}
              onCheckedChange={(checked) => control(checked ? "install" : "uninstall")}
            />
          }
        />
        {daemon?.listenAddress ? (
          <SettingsRow
            title={gt`Listen address`}
            control={<CopyValue value={daemon.listenAddress} label={gt`listen address`} />}
          />
        ) : null}
        {daemon?.spkiPin ? (
          <SettingsRow
            title={gt`Security fingerprint`}
            description={gt`Friends' devices check this when they connect, so no one can pretend to be this computer.`}
            control={
              <CopyValue
                value={daemon.spkiPin}
                display={shortFingerprint(daemon.spkiPin)}
                label={gt`security fingerprint`}
              />
            }
          />
        ) : null}
        <Collapsible>
          <div className="flex items-center gap-2 px-4 py-3">
            <CollapsibleTrigger
              render={<Button size="xs" variant="ghost-muted" />}
              aria-label={gt`Toggle diagnostics`}
            >
              <ChevronDownIcon />
              <T>Diagnostics (Doctor)</T>
            </CollapsibleTrigger>
            {failingChecks > 0 ? (
              <Badge variant="warning" size="sm">
                {failingChecks === 1 ? gt`1 issue` : gt`${{ count: failingChecks }} issues`}
              </Badge>
            ) : overview.doctor.length > 0 ? (
              <Badge variant="success" size="sm">
                <T>All checks pass</T>
              </Badge>
            ) : null}
            <Button size="xs" variant="ghost-muted" className="ms-auto" onClick={refresh}>
              <T>Refresh</T>
            </Button>
          </div>
          <CollapsiblePanel>
            <ul className="space-y-2 px-4 pb-3">
              {overview.doctor.length === 0 ? (
                <li className="text-xs text-muted-foreground">
                  <T>No diagnostics reported.</T>
                </li>
              ) : (
                overview.doctor.map((check) => <DoctorCheckItem key={check.id} check={check} />)
              )}
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      </SettingsGroup>
    </SettingsSection>
  );
}

function DoctorCheckItem({ check }: { readonly check: AgentLendDoctorCheck }) {
  return (
    <li className="flex items-start gap-2 text-xs" data-doctor-check={check.id}>
      <Badge
        size="sm"
        variant={check.status === "ok" ? "success" : check.status === "warn" ? "warning" : "error"}
      >
        {check.status === "ok" ? <T>OK</T> : check.status === "warn" ? <T>Warn</T> : <T>Fail</T>}
      </Badge>
      <span className="min-w-0 flex-1 space-y-0.5">
        <span className="block font-medium text-foreground">{check.label}</span>
        {check.message ? (
          <span className="block text-muted-foreground">{check.message}</span>
        ) : null}
        {check.fix ? (
          <span className="block text-muted-foreground">
            <T>
              Fix: <Var>{check.fix}</Var>
            </T>
          </span>
        ) : null}
      </span>
    </li>
  );
}

function ApprovalsSection({
  environmentId,
  approvals,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly approvals: ReadonlyArray<AgentLendPendingApproval>;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const { answerApproval } = useAgentLendCommands();
  const { busy, run } = useBusyAction();
  const answer = (approval: AgentLendPendingApproval, approved: boolean) =>
    void run(
      `${approval.id}:${approved}`,
      () => answerApproval({ environmentId, input: { approvalId: approval.id, approved } }),
      { failureTitle: gt`Could not answer the request` },
    );
  return (
    <SettingsSection title={gt`Requests waiting for you`} variant="plain">
      <SettingsGroup>
        {approvals.map((approval) => (
          <SettingsRow
            key={approval.id}
            title={gt`${{ peer: approval.peerName }} wants to borrow ${{ agent: approval.agent }}`}
            description={approval.body ?? approval.model ?? undefined}
            control={
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={readOnly || busy !== null}
                  onClick={() => answer(approval, false)}
                >
                  <T>Deny</T>
                </Button>
                <Button
                  size="xs"
                  disabled={readOnly || busy !== null}
                  onClick={() => answer(approval, true)}
                >
                  {approval.approveLabel ?? gt`Approve`}
                </Button>
              </div>
            }
          />
        ))}
      </SettingsGroup>
    </SettingsSection>
  );
}

function PeersSection({
  environmentId,
  peers,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly peers: ReadonlyArray<AgentLendPeer>;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const peerGroups = groupAgentLendPeers(peers);
  return (
    <SettingsSection
      title={gt`Friends`}
      variant="plain"
      headerAction={
        <div className="flex items-center gap-1.5">
          <AgentLendCreateInviteButton environmentId={environmentId} disabled={readOnly} />
          <AgentLendJoinPeerButton environmentId={environmentId} disabled={readOnly} />
        </div>
      }
    >
      <SettingsGroup>
        {peerGroups.length === 0 ? (
          <SettingsRow
            title={gt`No friends paired yet`}
            description={gt`Create an invite and send it to a friend, or paste one a friend sent you.`}
          />
        ) : (
          peerGroups.map((group) => (
            <PeerRow
              key={group.key}
              environmentId={environmentId}
              group={group}
              readOnly={readOnly}
            />
          ))
        )}
      </SettingsGroup>
    </SettingsSection>
  );
}

function LastSeen({ iso }: { readonly iso: string | null }) {
  const relative = useRelativeTimeState(iso);
  if (relative.status !== "relative") return null;
  return relative.suffix ? (
    <T>
      Seen <Var>{relative.value}</Var> <Var>{relative.suffix}</Var>
    </T>
  ) : (
    <T>
      Seen <Var>{relative.value}</Var>
    </T>
  );
}

function PeerRow({
  environmentId,
  group,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly group: AgentLendPeerGroup;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const { removePeer, pairBack } = useAgentLendCommands();
  const { busy, run } = useBusyAction();
  const nicknames = useClientSettings((settings) => settings.agentLendPeerNicknames);
  const nickname = resolveAgentLendPeerNickname(group.name, nicknames);
  const displayName = nickname ?? group.name;
  const [trustOpen, setTrustOpen] = useState(false);
  const [nicknameOpen, setNicknameOpen] = useState(false);
  const [nicknameDraft, setNicknameDraft] = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [pairingBack, setPairingBack] = useState(false);
  const pairingToast = useAgentLendPairingToast();
  const primaryBorrower = group.primaryBorrowerPeer;
  // Only target the single verified primary borrower record; never fan out trust across multiple unpinned peer IDs.
  const borrowerPeerIds = primaryBorrower ? [primaryBorrower.id] : [];

  const openNicknameDialog = () => {
    setNicknameDraft(nickname ?? "");
    setNicknameOpen(true);
  };

  const saveNickname = (nextRaw: string) => {
    const trimmed = nextRaw.trim();
    const nextMap = { ...nicknames };
    if (trimmed.length === 0 || trimmed === group.name) {
      delete nextMap[group.name];
    } else {
      nextMap[group.name] = trimmed;
    }
    void updateClientSettings({ agentLendPeerNicknames: nextMap });
    setNicknameOpen(false);
  };

  const remove = async () => {
    const removed = await run(
      "remove",
      async () => {
        // Their access first: the lender record's removal is what tells the friend's machine,
        // which then checks whether it can still borrow from here.
        const [first, ...rest] = group.peers.toSorted(
          (a, b) => Number(a.role === "lender") - Number(b.role === "lender"),
        );
        let lastResult = await removePeer({ environmentId, input: { peerId: first!.id } });
        for (const peer of rest) {
          if (lastResult._tag !== "Success") break;
          lastResult = await removePeer({ environmentId, input: { peerId: peer.id } });
        }
        return lastResult;
      },
      {
        success: gt`Removed ${{ peer: displayName }}`,
        failureTitle: gt`Could not remove ${{ peer: displayName }}`,
      },
    );
    if (removed) setConfirmRemove(false);
  };

  const oneWayLender =
    group.borrowerPeers.length === 0 && !group.allRevoked ? group.lenderPeers[0] : undefined;
  const finishPairing = async (peerId: string) => {
    setPairingBack(true);
    const result = await pairBack({ environmentId, input: { peerId } });
    setPairingBack(false);
    if (result._tag === "Success") {
      toastManager.add(pairingToast(result.value, displayName));
      return;
    }
    toastManager.add({
      type: "error",
      title: gt`Could not finish pairing with ${{ peer: displayName }}`,
      description: commandFailureMessage(result, gt`Agent-Lend did not finish the request.`),
    });
  };

  return (
    <SettingsRow
      data-agent-lend-peer={group.peers[0]!.id}
      title={
        <span className="inline-flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate">{displayName}</span>
          {nickname ? (
            <span className="truncate text-xs font-normal text-muted-foreground">{group.name}</span>
          ) : null}
          {group.borrowerPeers.length > 0 ? (
            <Badge variant="secondary" size="sm">
              <T>Lending</T>
            </Badge>
          ) : null}
          {group.lenderPeers.length > 0 ? (
            <Badge variant="info" size="sm">
              <T>Borrowing</T>
            </Badge>
          ) : null}
          {group.autoApproveEnabled ? (
            <Badge variant="success" size="sm">
              <T>Auto-approve</T>
            </Badge>
          ) : null}
          {group.allRevoked ? (
            <Badge variant="error" size="sm">
              <T>Revoked</T>
            </Badge>
          ) : null}
        </span>
      }
      description={
        <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
          {group.addresses.map((addr) => (
            <code key={addr} className="text-xs">
              {addr}
            </code>
          ))}
          <LastSeen iso={group.lastSeenAt} />
          {oneWayLender ? <T>They can't borrow from you yet</T> : null}
        </span>
      }
      control={
        <div className="flex shrink-0 items-center gap-1.5">
          {oneWayLender ? (
            <Button
              size="xs"
              disabled={readOnly || pairingBack || busy !== null}
              aria-busy={pairingBack}
              onClick={() => void finishPairing(oneWayLender.id)}
            >
              <T>Finish pairing</T>
            </Button>
          ) : null}
          <Button size="xs" variant="outline" onClick={openNicknameDialog}>
            <T>Nickname</T>
          </Button>
          {primaryBorrower ? (
            <Button
              size="xs"
              variant="outline"
              disabled={readOnly || group.allRevoked}
              onClick={() => setTrustOpen(true)}
            >
              <T>Auto-approve</T>
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="ghost-destructive"
            disabled={readOnly || busy !== null}
            onClick={() => setConfirmRemove(true)}
          >
            <T>Remove</T>
          </Button>
          <Dialog open={nicknameOpen} onOpenChange={setNicknameOpen}>
            <DialogPopup className="max-w-sm">
              <DialogHeader>
                <DialogTitle>
                  <T>Device nickname</T>
                </DialogTitle>
                <DialogDescription>
                  <T>
                    Shown above <Var>{group.name}</Var> across the model picker, leases and
                    notifications on this device.
                  </T>
                </DialogDescription>
              </DialogHeader>
              <DialogPanel>
                <form
                  id={`agent-lend-nickname-${group.key}`}
                  className="grid gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    saveNickname(nicknameDraft);
                  }}
                >
                  <Label htmlFor={`agent-lend-nickname-input-${group.key}`}>
                    <T>Nickname</T>
                  </Label>
                  <Input
                    id={`agent-lend-nickname-input-${group.key}`}
                    size="sm"
                    value={nicknameDraft}
                    placeholder={group.name}
                    onChange={(event) => setNicknameDraft(event.currentTarget.value)}
                  />
                </form>
              </DialogPanel>
              <DialogFooter>
                {nickname ? (
                  <Button
                    type="button"
                    variant="ghost"
                    className="me-auto"
                    onClick={() => saveNickname("")}
                  >
                    <T>Clear</T>
                  </Button>
                ) : null}
                <DialogClose render={<Button variant="outline" />}>
                  <T>Cancel</T>
                </DialogClose>
                <Button type="submit" form={`agent-lend-nickname-${group.key}`}>
                  <T>Save</T>
                </Button>
              </DialogFooter>
            </DialogPopup>
          </Dialog>
          {primaryBorrower ? (
            <AgentLendPeerTrustDialog
              environmentId={environmentId}
              peer={primaryBorrower}
              targetPeerIds={borrowerPeerIds}
              open={trustOpen}
              onOpenChange={setTrustOpen}
              readOnly={readOnly}
            />
          ) : null}
          <AlertDialog open={confirmRemove} onOpenChange={setConfirmRemove}>
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>{gt`Remove ${{ peer: displayName }}?`}</AlertDialogTitle>
                <AlertDialogDescription>
                  <T>
                    This removes you from each other's friends and ends any lease between you. If
                    their computer is offline, it catches up once it is back. To pair again, one of
                    you creates a new invite.
                  </T>
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose render={<Button variant="outline" />}>
                  <T>Cancel</T>
                </AlertDialogClose>
                <Button
                  variant="destructive"
                  disabled={busy !== null}
                  aria-busy={busy === "remove"}
                  onClick={() => void remove()}
                >
                  <T>Remove</T>
                </Button>
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        </div>
      }
    />
  );
}

function UsageMeter({
  label,
  used,
  cap,
  format,
}: {
  readonly label: string;
  readonly used: number | null;
  readonly cap: number | null;
  readonly format: (value: number) => string;
}) {
  if (used === null && cap === null) return null;
  // Go's `omitempty` omits zero-valued usage counters on untouched capped leases.
  const effectiveUsed = used ?? (cap !== null ? 0 : null);
  const fraction = usageFraction(effectiveUsed, cap);
  const usedText = effectiveUsed === null ? "?" : format(effectiveUsed);
  const capText = cap === null ? "∞" : format(cap);
  return (
    <div className="min-w-28 flex-1 space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="text-muted-foreground">{label}</span>
        <span className="text-foreground tabular-nums">
          {usedText} / {capText}
        </span>
      </div>
      {fraction !== null ? (
        <div
          role="meter"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(fraction * 100)}
          className="h-1 overflow-hidden rounded-full bg-muted"
        >
          <div
            className={cn(
              "h-full rounded-full",
              fraction >= 0.9 ? "bg-destructive" : fraction >= 0.7 ? "bg-warning" : "bg-primary",
            )}
            style={{ width: `${fraction * 100}%` }}
          />
        </div>
      ) : null}
    </div>
  );
}

const formatPct = (value: number) => `${Math.round(value * 10) / 10}%`;
const formatUsd = (value: number) => `$${value.toFixed(2)}`;
const formatTokens = (value: number) =>
  value >= 1_000_000
    ? `${Math.round(value / 100_000) / 10}M`
    : value >= 1_000
      ? `${Math.round(value / 100) / 10}k`
      : String(value);

function LeaseExpiry({ expiresAt }: { readonly expiresAt: string | null }) {
  const nowMs = useNowSecond();
  const remaining = remainingMsUntil(expiresAt, nowMs);
  if (remaining === null) return null;
  const countdown = formatCountdown(remaining);
  return remaining > 0 ? (
    <T>
      Ends in <Var>{countdown}</Var>
    </T>
  ) : (
    <T>Ended</T>
  );
}

type LeaseUsageFields = Pick<
  AgentLendLentLease,
  | "usedFiveHourPct"
  | "fiveHourCapPct"
  | "usedWeeklyPct"
  | "weeklyCapPct"
  | "usedUsd"
  | "maxUsd"
  | "usedTokens"
  | "maxTokens"
>;

function LeaseUsage({ lease }: { readonly lease: LeaseUsageFields }) {
  const gt = useGT();
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-2">
      <UsageMeter
        label={gt`5-hour`}
        used={lease.usedFiveHourPct}
        cap={lease.fiveHourCapPct}
        format={formatPct}
      />
      <UsageMeter
        label={gt`Weekly`}
        used={lease.usedWeeklyPct}
        cap={lease.weeklyCapPct}
        format={formatPct}
      />
      <UsageMeter label={gt`Spend`} used={lease.usedUsd} cap={lease.maxUsd} format={formatUsd} />
      <UsageMeter
        label={gt`Tokens`}
        used={lease.usedTokens}
        cap={lease.maxTokens}
        format={formatTokens}
      />
    </div>
  );
}

function LeaseStateBadge({ state }: { readonly state: AgentLendLentLease["state"] }) {
  switch (state) {
    case "active":
      return (
        <Badge variant="success" size="sm">
          <T>Active</T>
        </Badge>
      );
    case "paused":
      return (
        <Badge variant="warning" size="sm">
          <T>Paused</T>
        </Badge>
      );
    case "awaiting_approval":
      return (
        <Badge variant="info" size="sm">
          <T>Waiting for approval</T>
        </Badge>
      );
    case "starting":
      return (
        <Badge variant="info" size="sm">
          <T>Starting</T>
        </Badge>
      );
    case "ended":
      return (
        <Badge variant="secondary" size="sm">
          <T>Ended</T>
        </Badge>
      );
  }
}

function LeaseCard({
  lease,
  direction,
  action,
}: {
  readonly lease: LeaseUsageFields &
    Pick<AgentLendLentLease, "leaseId" | "peerName" | "agent" | "model" | "state" | "expiresAt">;
  readonly direction: "lent" | "borrowed";
  readonly action: ReactNode;
}) {
  const nicknames = useClientSettings((settings) => settings.agentLendPeerNicknames);
  const peerDisplayName = agentLendPeerDisplayName(lease.peerName, nicknames);
  return (
    <div
      data-slot="settings-row"
      data-agent-lend-lease={lease.leaseId}
      className="space-y-2 px-4 py-3"
    >
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
            <span className="truncate">
              {direction === "lent" ? (
                <T>
                  To <Var>{peerDisplayName}</Var>
                </T>
              ) : (
                <T>
                  From <Var>{peerDisplayName}</Var>
                </T>
              )}
            </span>
            <LeaseStateBadge state={lease.state} />
          </div>
          <div className="flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
            <code>{lease.model ? `${lease.agent} · ${lease.model}` : lease.agent}</code>
            <LeaseExpiry expiresAt={lease.expiresAt} />
          </div>
        </div>
        {action}
      </div>
      <LeaseUsage lease={lease} />
    </div>
  );
}

function LeasesSection({
  environmentId,
  lent,
  borrowed,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly lent: ReadonlyArray<AgentLendLentLease>;
  readonly borrowed: ReadonlyArray<AgentLendBorrowedLeaseRecord>;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const { revokeLease, releaseLease } = useAgentLendCommands();
  const { busy, run } = useBusyAction();
  const nowMs = useNowSecond();
  const activeLent = lent.filter((lease) => isActiveUnexpiredLease(lease, nowMs));
  const activeBorrowed = borrowed.filter((lease) => isActiveUnexpiredLease(lease, nowMs));

  return (
    <>
      <SettingsSection title={gt`Lent out`} variant="plain">
        <SettingsGroup>
          {activeLent.length === 0 ? (
            <SettingsRow
              title={gt`Nothing lent right now`}
              description={gt`Leases friends borrow from you show up here with their live usage.`}
            />
          ) : (
            activeLent.map((lease) => (
              <LeaseCard
                key={lease.leaseId}
                lease={lease}
                direction="lent"
                action={
                  <Button
                    size="xs"
                    variant="destructive-outline"
                    disabled={readOnly || busy !== null}
                    aria-busy={busy === lease.leaseId}
                    onClick={() =>
                      void run(
                        lease.leaseId,
                        () => revokeLease({ environmentId, input: { leaseId: lease.leaseId } }),
                        {
                          success: gt`Lease revoked`,
                          failureTitle: gt`Could not revoke the lease`,
                        },
                      )
                    }
                  >
                    <T>Revoke</T>
                  </Button>
                }
              />
            ))
          )}
        </SettingsGroup>
      </SettingsSection>
      <SettingsSection title={gt`Borrowed`} variant="plain">
        <SettingsGroup>
          {activeBorrowed.length === 0 ? (
            <SettingsRow
              title={gt`Nothing borrowed right now`}
              description={gt`Pick a friend's model in the model picker to borrow it.`}
            />
          ) : (
            activeBorrowed.map((lease) => (
              <LeaseCard
                key={lease.leaseId}
                lease={lease}
                direction="borrowed"
                action={
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={readOnly || busy !== null}
                    aria-busy={busy === lease.leaseId}
                    onClick={() =>
                      void run(
                        lease.leaseId,
                        () => releaseLease({ environmentId, input: { leaseId: lease.leaseId } }),
                        {
                          success: gt`Lease released`,
                          failureTitle: gt`Could not release the lease`,
                        },
                      )
                    }
                  >
                    <T>Release</T>
                  </Button>
                }
              />
            ))
          )}
        </SettingsGroup>
      </SettingsSection>
    </>
  );
}

type LenderPatch = NonNullable<AgentLendUpdateConfigInput["lender"]>;

/** A text field that saves when it loses focus or on Enter. */
function CommitField({
  value,
  ariaLabel,
  disabled,
  placeholder,
  inputMode,
  onCommit,
}: {
  readonly value: string;
  readonly ariaLabel: string;
  readonly disabled: boolean;
  readonly placeholder?: string;
  readonly inputMode?: "decimal" | "numeric" | "text";
  /** Returns false when the text is not valid. */
  readonly onCommit: (text: string) => boolean;
}) {
  const [draft, setDraft] = useState(value);
  const [invalid, setInvalid] = useState(false);
  const [lastValue, setLastValue] = useState(value);
  if (lastValue !== value) {
    setLastValue(value);
    setDraft(value);
    setInvalid(false);
  }
  const commit = () => {
    if (draft === value) return;
    setInvalid(!onCommit(draft));
  };
  return (
    <Input
      size="sm"
      className="w-40"
      value={draft}
      placeholder={placeholder}
      inputMode={inputMode}
      disabled={disabled}
      aria-label={ariaLabel}
      aria-invalid={invalid || undefined}
      onChange={(event) => {
        setInvalid(false);
        setDraft(event.currentTarget.value);
      }}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
      }}
    />
  );
}

function LendingPolicySection({
  environmentId,
  config,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly config: AgentLendLenderConfig;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const { updateConfig } = useAgentLendCommands();
  const { busy, run } = useBusyAction();
  const [confirmGo, setConfirmGo] = useState(false);
  const disabled = readOnly || busy !== null;

  const save = (key: string, lender: LenderPatch) =>
    run(key, () => updateConfig({ environmentId, input: { lender } }), {
      failureTitle: gt`Could not update lending settings`,
    });

  const numberCommit =
    (
      key: keyof LenderPatch,
      bounds: { readonly min: number; readonly max?: number },
      nullable: boolean,
    ) =>
    (text: string) => {
      const parsed = parseOptionalNumber(text, bounds);
      if (parsed === "invalid" || (parsed === null && !nullable)) return false;
      void save(key, { [key]: parsed } as LenderPatch);
      return true;
    };

  const toggleProvider = (provider: string, checked: boolean) => {
    const next = checked
      ? [...config.allowedOpenCodeProviders.filter((existing) => existing !== provider), provider]
      : config.allowedOpenCodeProviders.filter((existing) => existing !== provider);
    void save("allowedOpenCodeProviders", { allowedOpenCodeProviders: next });
  };

  return (
    <SettingsSection title={gt`Lending policy`} variant="plain">
      <SettingsGroup>
        <SettingsRow
          title={gt`Display name`}
          description={gt`What friends see in their model picker.`}
          control={
            <CommitField
              value={config.name ?? ""}
              ariaLabel={gt`Display name`}
              disabled={disabled}
              onCommit={(text) => {
                const trimmed = text.trim();
                if (trimmed.length === 0) return false;
                void save("name", { name: trimmed });
                return true;
              }}
            />
          }
        />
        <SettingsRow
          title={gt`Share live usage with paired friends`}
          description={gt`When on, paired friends see your 5-hour and weekly usage percentages and reset countdowns in their model picker, so they know how much is left before they ask.`}
          control={
            <Switch
              checked={config.shareUsageSummary}
              disabled={disabled}
              aria-label={gt`Share live usage with paired friends`}
              onCheckedChange={(checked) =>
                void save("shareUsageSummary", { shareUsageSummary: Boolean(checked) })
              }
            />
          }
        />
        <SettingsRow
          title={gt`5-hour safety reserve`}
          description={gt`The share of your own 5-hour quota friends can never use (1–99%).`}
          control={
            <CommitField
              value={formatOptionalNumber(config.reservePct ?? 25)}
              ariaLabel={gt`Safety reserve percent`}
              inputMode="numeric"
              disabled={disabled}
              onCommit={numberCommit("reservePct", { min: 1, max: 99 }, false)}
            />
          }
        />
        <SettingsRow
          title={gt`Default lease hours`}
          description={gt`How long a lease runs when the friend doesn't ask for a length. Blank for no default.`}
          control={
            <CommitField
              value={formatOptionalNumber(config.defaultMaxHours)}
              ariaLabel={gt`Default lease hours`}
              inputMode="decimal"
              placeholder={gt`None`}
              disabled={disabled}
              onCommit={numberCommit("defaultMaxHours", { min: 0 }, true)}
            />
          }
        />
        <SettingsRow
          title={gt`Maximum lease hours`}
          description={gt`The longest lease a friend can get. Blank for no maximum.`}
          control={
            <CommitField
              value={formatOptionalNumber(config.maxLeaseHours)}
              ariaLabel={gt`Maximum lease hours`}
              inputMode="decimal"
              placeholder={gt`None`}
              disabled={disabled}
              onCommit={numberCommit("maxLeaseHours", { min: 0 }, true)}
            />
          }
        />
        <SettingsRow
          title={gt`Approval timeout`}
          description={gt`Seconds a request waits for your answer before it is denied.`}
          control={
            <CommitField
              value={formatOptionalNumber(config.approvalTimeoutSeconds)}
              ariaLabel={gt`Approval timeout in seconds`}
              inputMode="numeric"
              disabled={disabled}
              onCommit={numberCommit("approvalTimeoutSeconds", { min: 0 }, false)}
            />
          }
        />
        <SettingsRow
          title={gt`OpenCode USD providers`}
          description={gt`Providers a friend's OpenCode lease may bill in dollars against your keys.`}
        >
          <div className="flex flex-wrap gap-2 px-4 pb-3">
            {AGENT_LEND_OPENCODE_PROVIDERS.map((provider) => (
              <label
                key={provider}
                className="flex cursor-pointer items-center gap-2 rounded-md border border-border/60 px-2.5 py-1.5 text-sm text-foreground"
              >
                <Switch
                  checked={config.allowedOpenCodeProviders.includes(provider)}
                  disabled={disabled}
                  aria-label={gt`Allow ${{ provider: OPENCODE_PROVIDER_LABELS[provider] }}`}
                  onCheckedChange={(checked) => toggleProvider(provider, Boolean(checked))}
                />
                {OPENCODE_PROVIDER_LABELS[provider]}
              </label>
            ))}
          </div>
        </SettingsRow>
        <SettingsRow
          title={gt`Lend OpenCode Go`}
          description={gt`Lets friends use your OpenCode Go subscription. Off until you confirm your balance can't be charged.`}
          control={
            <Switch
              checked={config.openCodeGoEnabled}
              disabled={disabled}
              aria-label={gt`Lend OpenCode Go`}
              onCheckedChange={(checked) => {
                if (checked) {
                  setConfirmGo(true);
                  return;
                }
                void save("openCodeGoEnabled", { openCodeGoEnabled: false });
              }}
            />
          }
        />
        <SettingsRow
          title={gt`Experimental agents`}
          description={gt`Also lend agents Agent-Lend marks experimental.`}
          control={
            <Switch
              checked={config.allowExperimentalAgents}
              disabled={disabled}
              aria-label={gt`Lend experimental agents`}
              onCheckedChange={(checked) =>
                void save("allowExperimentalAgents", { allowExperimentalAgents: Boolean(checked) })
              }
            />
          }
        />
      </SettingsGroup>
      <AlertDialog open={confirmGo} onOpenChange={setConfirmGo}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Lend OpenCode Go?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                Before you turn this on, open your OpenCode account and check that Use balance is
                off and your paid budget is $0. Otherwise a friend's lease could charge your card.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              disabled={disabled}
              onClick={() => {
                setConfirmGo(false);
                void save("openCodeGoEnabled", { openCodeGoEnabled: true });
              }}
            >
              <T>I checked, lend OpenCode Go</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsSection>
  );
}
