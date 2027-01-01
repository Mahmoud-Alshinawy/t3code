import { useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { AgentLendLendableAgent } from "@t3tools/contracts/agentLend";
import { AuthOrchestrationOperateScope, AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useRoute } from "nitro-ui-navigation";
import { useState, useSyncExternalStore } from "react";
import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { agentLend } from "../../state/agentLend.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { chooseOption, confirmAlert, copyText, promptSecret, showAlert } from "../../ui/uikit.ts";
import type { ModelOption } from "../modelPicker/modelOptions.ts";
import { ActionRow, Note, SettingsPage, TextBlock, ToggleRow } from "../settings/controls.tsx";

const readMinuteMs = () => Date.parse(`${minuteTick.getSnapshot()}:00.000Z`);

function useLending(environmentId: EnvironmentId, showsApprovals: boolean) {
  const m = useMessages();
  const manage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const feed = showsApprovals && manage ? agentLend.approverState : agentLend.state;
  const result = useAtomValue(feed(environmentId));
  const state = AsyncResult.getOrElse(result, () => null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const operate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  async function run<A>(command: () => Promise<AtomCommandResult<A, unknown>>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await command();
      if (response._tag === "Success") return response.value;
      const failure = squashAtomCommandFailure(response);
      setError(failure instanceof Error ? failure.message : m(msg("Agent-Lend request failed.")));
    } finally {
      setBusy(false);
    }
  }
  const notice =
    error ??
    (result._tag === "Failure"
      ? m(msg("Agent-Lend is unavailable on this environment."))
      : state === null
        ? m(msg("Connecting…"))
        : !state.overview.installed
          ? m(msg("Install agent-lend on this environment to get started."))
          : null);
  return { m, state, run, busy, operate, manage, notice };
}

export function AgentLendScreen() {
  const { environmentId } = useRoute().params as SettingsRoutes["AgentLend"];
  // A hidden screen must not take approval requests away from the lender's desktop.
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const { m, state, run, busy, operate, manage, notice } = useLending(
    environmentId,
    focused && foreground,
  );
  const overview = state?.overview;
  const invite = async () => {
    const result = await run(() =>
      runAtomCommand(appAtomRegistry, agentLend.createInvite, { environmentId, input: {} }),
    );
    if (
      result &&
      (await showAlert(m(msg("Single-use invite")), result.invite, [
        { title: m(msg("Close")), style: "cancel" },
        { title: m(msg("Copy invite")) },
      ])) === 1
    )
      copyText(result.invite);
  };
  const join = async () => {
    const token = (
      await promptSecret({
        title: m(msg("Join a friend")),
        placeholder: m(msg("Invite token")),
        confirmText: m(msg("Join")),
      })
    )?.trim();
    if (token)
      await run(() =>
        runAtomCommand(appAtomRegistry, agentLend.joinPeer, {
          environmentId,
          input: { invite: token },
        }),
      );
  };
  const nowMs = useSyncExternalStore(minuteTick.subscribe, readMinuteMs, readMinuteMs);
  const isLiveLease = (l: { readonly state: string; readonly expiresAt: string | null }) => {
    if (l.state === "ended") return false;
    if (l.expiresAt === null) return true;
    const at = Date.parse(l.expiresAt);
    return Number.isNaN(at) || at > nowMs;
  };
  const liveBorrowed = (state?.activeLeases ?? []).filter(
    (l) => (l.state === "active" || l.state === "paused") && isLiveLease(l),
  );
  const leases = [
    ...liveBorrowed,
    ...(overview?.borrowedLeaseBook ?? []).filter(
      (l) => isLiveLease(l) && !liveBorrowed.some((a) => a.leaseId === l.leaseId),
    ),
  ];
  const lentLeases = (overview?.activeLeases ?? []).filter(isLiveLease);
  return (
    <SettingsPage>
      {notice ? <Note>{notice}</Note> : null}
      {overview?.installed ? (
        <GroupedSection title={m(msg("Agent-Lend"))}>
          <TextBlock
            title={overview.daemon?.running ? m(msg("Running")) : m(msg("Stopped"))}
            lines={[overview.version ?? ""]}
          />
          {!overview.daemon?.running ? (
            <ActionRow
              icon="play.circle"
              title={m(msg("Start lending"))}
              disabled={!manage || busy}
              onPress={() =>
                void run(() =>
                  runAtomCommand(appAtomRegistry, agentLend.init, {
                    environmentId,
                    input: { lend: true },
                  }),
                )
              }
            />
          ) : null}
          <ActionRow
            icon="person.badge.plus"
            title={m(msg("Create invite"))}
            disabled={busy || !manage || !overview.daemon?.running}
            onPress={() => void invite()}
          />
          <ActionRow
            icon="link"
            title={m(msg("Join a friend"))}
            disabled={busy || !manage}
            onPress={() => void join()}
          />
          <ToggleRow
            title={m(msg("Share usage summaries"))}
            value={overview.lenderConfig?.shareUsageSummary ?? null}
            disabled={busy || !manage}
            onChange={(shareUsageSummary) =>
              void run(() =>
                runAtomCommand(appAtomRegistry, agentLend.updateConfig, {
                  environmentId,
                  input: { lender: { shareUsageSummary } },
                }),
              )
            }
          />
        </GroupedSection>
      ) : null}
      {manage
        ? state?.pendingApprovals.map((approval) => (
            <GroupedSection key={approval.id} title={approval.peerName + " · " + approval.agent}>
              <TextBlock lines={[approval.body ?? approval.model ?? approval.agent]} />
              {[true, false].map((approved) => (
                <ActionRow
                  key={String(approved)}
                  icon={approved ? "checkmark.circle" : "xmark.circle"}
                  title={approved ? (approval.approveLabel ?? m(msg("Approve"))) : m(msg("Deny"))}
                  disabled={busy}
                  onPress={() =>
                    void run(() =>
                      runAtomCommand(appAtomRegistry, agentLend.answerApproval, {
                        environmentId,
                        input: { approvalId: approval.id, approved },
                      }),
                    )
                  }
                />
              ))}
            </GroupedSection>
          ))
        : null}
      {overview?.installed ? (
        <GroupedSection title={m(msg("Paired friends"))}>
          {overview.peers.length === 0 ? (
            <TextBlock lines={[m(msg("No paired friends yet."))]} />
          ) : null}
          {(() => {
            const pinned = new Map<
              string,
              { name: string; lending: boolean; borrowing: boolean; allRevoked: boolean }
            >();
            const unpinned: Array<(typeof overview.peers)[number]> = [];
            for (const peer of overview.peers) {
              const pin = peer.spkiPin?.trim().toLowerCase() ?? "";
              if (pin.length > 0) {
                const key = `pin:${pin}`;
                const entry = pinned.get(key) ?? {
                  name: peer.name,
                  lending: false,
                  borrowing: false,
                  allRevoked: true,
                };
                if (!peer.revoked) {
                  entry.allRevoked = false;
                  if (peer.role === "borrower") entry.lending = true;
                  if (peer.role === "lender") entry.borrowing = true;
                }
                pinned.set(key, entry);
              } else {
                unpinned.push(peer);
              }
            }
            const pinnedByName = new Map<string, string[]>();
            for (const [key, entry] of pinned) {
              const name = entry.name.trim().toLocaleLowerCase();
              if (!name) continue;
              pinnedByName.set(name, [...(pinnedByName.get(name) ?? []), key]);
            }
            const unpinnedBorrowerCounts = new Map<string, number>();
            for (const peer of unpinned) {
              if (peer.revoked) continue;
              const name = peer.name.trim().toLocaleLowerCase();
              if (!name) continue;
              unpinnedBorrowerCounts.set(name, (unpinnedBorrowerCounts.get(name) ?? 0) + 1);
            }
            const grouped = new Map(pinned);
            for (const peer of unpinned) {
              const name = peer.name.trim().toLocaleLowerCase();
              const matchingPinned = name ? (pinnedByName.get(name) ?? []) : [];
              const borrowerCount = name ? (unpinnedBorrowerCounts.get(name) ?? 0) : 0;
              if (
                !peer.revoked &&
                peer.role === "borrower" &&
                matchingPinned.length === 1 &&
                borrowerCount === 1
              ) {
                const entry = grouped.get(matchingPinned[0]!)!;
                entry.lending = true;
                entry.allRevoked = false;
              } else {
                grouped.set(`id:${peer.id}`, {
                  name: peer.name,
                  lending: !peer.revoked && peer.role === "borrower",
                  borrowing: !peer.revoked && peer.role === "lender",
                  allRevoked: peer.revoked,
                });
              }
            }
            return [...grouped.entries()].map(([key, group]) => {
              const tags = group.allRevoked
                ? [m(msg("Revoked"))]
                : [
                    ...(group.lending ? [m(msg("Lending"))] : []),
                    ...(group.borrowing ? [m(msg("Borrowing"))] : []),
                  ];
              return <TextBlock key={key} title={group.name} lines={[tags.join(" · ")]} />;
            });
          })()}
        </GroupedSection>
      ) : null}
      {leases.length || lentLeases.length ? (
        <GroupedSection title={m(msg("Leases"))}>
          {leases.map((l) => (
            <ActionRow
              key={l.leaseId}
              icon="stop.circle"
              title={m(msg`Release ${{ agent: l.agent }} from ${{ friend: l.peerName }}`)}
              disabled={!operate || busy}
              onPress={() =>
                void run(() =>
                  runAtomCommand(appAtomRegistry, agentLend.releaseLease, {
                    environmentId,
                    input: { leaseId: l.leaseId },
                  }),
                )
              }
            />
          ))}
          {lentLeases.map((l) => (
            <ActionRow
              key={l.leaseId}
              icon="xmark.circle"
              title={m(msg`Revoke ${{ agent: l.agent }} for ${{ friend: l.peerName }}`)}
              disabled={!manage || busy}
              onPress={() =>
                void run(() =>
                  runAtomCommand(appAtomRegistry, agentLend.revokeLease, {
                    environmentId,
                    input: { leaseId: l.leaseId },
                  }),
                )
              }
            />
          ))}
        </GroupedSection>
      ) : null}
    </SettingsPage>
  );
}

export function AgentLendPicker({
  environmentId,
  options,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly options: ReadonlyArray<ModelOption>;
  readonly onSelect: (selection: ModelSelection) => void;
}) {
  const { m, state, run, busy, operate, notice } = useLending(environmentId, false);
  const probe = agentLend.probePeers({ environmentId, input: {} });
  const peers = useAtomValue(probe);
  const catalogs = state?.peerCatalogs.length
    ? state.peerCatalogs
    : AsyncResult.getOrElse(peers, () => null)?.peerCatalogs;
  const request = async (peerId: string, agent: AgentLendLendableAgent) => {
    const providers = agent.proxyProviders.length ? agent.proxyProviders : agent.providers;
    const provider =
      agent.agent === "opencode"
        ? providers.length > 1
          ? providers[
              await chooseOption(
                m(msg("Choose provider")),
                providers.map((title) => ({ title, selected: false })),
              )
            ]
          : providers[0]
        : agent.provider;
    if (agent.agent === "opencode" && !provider) return;
    const usd = agent.quotaKind === "usd_tokens_turns" || agent.agent === "opencode";
    if (
      !(await confirmAlert({
        title: m(msg("Request a lease?")),
        message: usd
          ? m(msg("Borrow for one hour with a $1 limit."))
          : m(msg("Borrow for one hour with a 10% limit on the five-hour window.")),
        confirmTitle: m(msg("Request")),
      }))
    )
      return;
    const model = agent.models.find(
      (item) => !provider || !item.group || item.group === provider,
    )?.id;
    const result = await run(() =>
      runAtomCommand(appAtomRegistry, agentLend.requestLease, {
        environmentId,
        input: {
          agent: agent.agent,
          peerId,
          maxHours: 1,
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
          ...(usd ? { maxUsd: 1 } : { fiveHourPct: 10 }),
        },
      }),
    );
    if (result?.defaultModel)
      onSelect({ instanceId: result.lease.instanceId, model: result.defaultModel });
  };
  return (
    <SettingsPage>
      {notice ? <Note>{notice}</Note> : null}
      {busy ? <Note>{m(msg("Waiting for approval…"))}</Note> : null}
      {state?.activeLeases.map((l) => {
        const models = options.filter(
          (o) =>
            o.providerKey === l.instanceId &&
            (!l.allowedModels.length || l.allowedModels.includes(o.selection.model)),
        );
        const fallback = l.model ?? l.allowedModels[0];
        return (
          <GroupedSection key={l.leaseId} title={l.peerName + " · " + l.agent}>
            {l.state !== "active" ? (
              <TextBlock lines={[l.pauseReason ?? m(msg("Waiting for approval…"))]} />
            ) : models.length ? (
              models.map((o) => (
                <ActionRow
                  key={o.key}
                  title={o.shortName}
                  icon="bolt"
                  disabled={!operate}
                  onPress={() => onSelect(o.selection)}
                />
              ))
            ) : fallback ? (
              <ActionRow
                icon="bolt"
                title={fallback}
                disabled={!operate}
                onPress={() => onSelect({ instanceId: l.instanceId, model: fallback })}
              />
            ) : (
              <TextBlock lines={[m(msg("Loading models…"))]} />
            )}
          </GroupedSection>
        );
      })}
      <GroupedSection title={m(msg("Agent-Lend"))}>
        <ActionRow
          icon="arrow.clockwise"
          title={m(msg("Refresh friends"))}
          busy={peers.waiting}
          onPress={() => appAtomRegistry.refresh(probe)}
        />
        {peers._tag === "Failure" ? (
          <TextBlock lines={[m(msg("Could not reach paired friends."))]} />
        ) : catalogs?.length === 0 ? (
          <TextBlock lines={[m(msg("Pair a friend in Providers settings."))]} />
        ) : null}
      </GroupedSection>
      {catalogs?.map((c) => (
        <GroupedSection key={c.peer.id} title={c.peer.name}>
          {!c.online || !c.agents.length ? (
            <TextBlock lines={[c.error ?? m(msg("No agents available."))]} />
          ) : null}
          {c.agents.map((a) => {
            const usage = [
              a.usage?.fiveHourPct == null ? null : m(msg`5h ${{ used: a.usage.fiveHourPct }}%`),
              a.usage?.weeklyPct == null ? null : m(msg`Weekly ${{ used: a.usage.weeklyPct }}%`),
            ].filter(Boolean);
            return (
              <ActionRow
                key={a.agent}
                icon="arrow.down.circle"
                disabled={busy || !operate || !c.online || !a.available || !a.proxyCapable}
                title={[a.label ?? a.agent, ...usage, a.reason].filter(Boolean).join(" · ")}
                onPress={() => void request(c.peer.id, a)}
              />
            );
          })}
        </GroupedSection>
      ))}
    </SettingsPage>
  );
}
