import { useAtomValue } from "@effect/atom-react";
import { secondTick } from "@t3tools/client-runtime/clock";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { AgentLendPendingApproval } from "@t3tools/contracts/agentLend";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { msg, T, useMessages, Var } from "gt-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import type { MessageResolver } from "~/i18n/messages";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useClientSettings } from "../../hooks/useSettings";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { agentLendEnvironment } from "../../state/agentLend";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { DialogWindow } from "../DialogWindow";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { AgentLendIcon } from "./AgentLendIcon";
import { agentLendAgentLabel } from "./AgentLendLeaseBanner";
import { agentLendPeerDisplayName } from "./agentLendPicker.logic";

/** Labels for what a peer asks to borrow: the agent, then each cap it asked for. */
function agentLendApprovalSummary(
  approval: AgentLendPendingApproval,
  resolve: MessageResolver,
): string[] {
  const agent = [agentLendAgentLabel(approval.agent), approval.provider, approval.model]
    .filter((part): part is string => part !== null && part.length > 0)
    .join(" · ");
  const parts = [agent];
  if (approval.fiveHourPct !== null) {
    const pct = approval.fiveHourPct;
    parts.push(resolve(msg`${{ pct }}% of 5h`));
  }
  if (approval.weeklyPct !== null) {
    const pct = approval.weeklyPct;
    parts.push(resolve(msg`${{ pct }}% of weekly`));
  }
  if (approval.maxUsd !== null) {
    const usd = approval.maxUsd.toFixed(2);
    parts.push(resolve(msg`up to $${{ usd }}`));
  }
  if (approval.maxTokens !== null) {
    const tokens = new Intl.NumberFormat(undefined, { notation: "compact" }).format(
      approval.maxTokens,
    );
    parts.push(resolve(msg`up to ${{ tokens }} tokens`));
  }
  if (approval.durationSeconds !== null) {
    const time = formatDuration(approval.durationSeconds * 1000, resolve);
    parts.push(resolve(msg`for ${{ time }}`));
  }
  return parts;
}

function readSecondMs() {
  return secondTick.getSnapshot();
}

function approvalExpiresAtMs(approval: AgentLendPendingApproval): number | null {
  if (approval.expiresAt === null) return null;
  const parsed = Date.parse(approval.expiresAt);
  return Number.isFinite(parsed) ? parsed : null;
}

function ApprovalCountdown({ expiresAtMs }: { readonly expiresAtMs: number }) {
  const m = useMessages();
  const nowMs = useSyncExternalStore(secondTick.subscribe, readSecondMs, readSecondMs);
  const remainingMs = expiresAtMs - nowMs;
  if (remainingMs <= 0) {
    return (
      <Badge variant="error">
        <T>Expired</T>
      </Badge>
    );
  }
  const seconds = Math.ceil(remainingMs / 1000);
  const time = seconds < 60 ? m(msg`${{ seconds }}s`) : formatDuration(remainingMs, m);
  return (
    <Badge variant={seconds <= 30 ? "warning" : "outline"}>{m(msg`Expires in ${{ time }}`)}</Badge>
  );
}

/** Tells a lender who is looking elsewhere that a peer is waiting on them. */
function notifyApproval(
  approval: AgentLendPendingApproval,
  resolve: MessageResolver,
  nicknames?: Readonly<Record<string, string>>,
) {
  if (typeof document === "undefined") return;
  if (document.visibilityState !== "hidden" && document.hasFocus()) return;
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  const peer = agentLendPeerDisplayName(approval.peerName, nicknames);
  const agent = agentLendAgentLabel(approval.agent);
  const notification = new Notification(resolve(msg`Lease request from ${{ peer }}`), {
    body: resolve(msg`${{ peer }} wants to borrow ${{ agent }}. Open T3 Code to answer.`),
    tag: `agent-lend-approval:${approval.id}`,
  });
  notification.onclick = () => {
    window.focus();
    notification.close();
  };
}

/** Peers' requests to borrow from this machine, asked one at a time wherever the user works. */
export function AgentLendApprovalHost() {
  const environmentId = usePrimaryEnvironmentId();
  const canAnswer = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  if (environmentId === null || !canAnswer) return null;
  return <AgentLendApprovalDialog key={environmentId} environmentId={environmentId} />;
}

function AgentLendApprovalDialog({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const state = AsyncResult.getOrElse(
    useAtomValue(agentLendEnvironment.approverState(environmentId)),
    () => null,
  );
  const answerApproval = useAtomCommand(agentLendEnvironment.answerApproval, {
    reportFailure: false,
  });
  return (
    <AgentLendApprovalPrompt
      approvals={state?.pendingApprovals ?? []}
      answer={(approvalId, approved) =>
        answerApproval({ environmentId, input: { approvalId, approved } })
      }
    />
  );
}

/** Answers a pending approval: the environment's `answerApproval` command, bound to it. */
export type AgentLendAnswerApproval = (
  approvalId: string,
  approved: boolean,
) => Promise<AtomCommandResult<unknown, unknown>>;

/** Asks about the first of `approvals`, the queue the lender's feed holds. */
export function AgentLendApprovalPrompt({
  approvals,
  answer,
}: {
  readonly approvals: ReadonlyArray<AgentLendPendingApproval>;
  readonly answer: AgentLendAnswerApproval;
}) {
  const m = useMessages();
  const nicknames = useClientSettings((settings) => settings.agentLendPeerNicknames);
  const approval = approvals[0] ?? null;
  const approvalPeerName =
    approval === null ? "" : agentLendPeerDisplayName(approval.peerName, nicknames);
  const [busy, setBusy] = useState<{ readonly id: string; readonly approved: boolean } | null>(
    null,
  );
  const notified = useRef(new Set<string>());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fires a system notification once per approval that arrives while the window is hidden or unfocused
  useEffect(() => {
    for (const pending of approvals) {
      if (notified.current.has(pending.id)) continue;
      notified.current.add(pending.id);
      notifyApproval(pending, m, nicknames);
    }
  }, [approvals, m, nicknames]);

  const respond = async (target: AgentLendPendingApproval, approved: boolean) => {
    setBusy({ id: target.id, approved });
    const result = await answer(target.id, approved);
    setBusy(null);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title: approved ? m(msg("Could not approve the lease")) : m(msg("Could not deny the lease")),
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
    });
  };

  const open = approval !== null;
  const expiresAtMs = approval === null ? null : approvalExpiresAtMs(approval);
  const expired = useDeadlinePassed(expiresAtMs);
  const answering = busy !== null && busy.id === approval?.id;
  return (
    <DialogWindow open={open} onWindowClosed={() => {}}>
      {/* Only Approve or Deny answers: a stray Escape must not decide for the lender. */}
      <AlertDialog open={open}>
        <AlertDialogPopup className="max-w-xl">
          {approval === null ? null : (
            <>
              <AlertDialogHeader>
                <div className="flex items-center gap-2">
                  <AgentLendIcon className="size-5 shrink-0" />
                  <AlertDialogTitle className="min-w-0 flex-1 wrap-anywhere">
                    <T>
                      Lease request from <Var>{approvalPeerName}</Var>
                    </T>
                  </AlertDialogTitle>
                  {approvals.length > 1 ? (
                    <Badge variant="outline">{m(msg`1 of ${{ count: approvals.length }}`)}</Badge>
                  ) : null}
                </div>
                <AlertDialogDescription>
                  <T>
                    <Var>{approvalPeerName}</Var> wants to borrow an agent subscription on this
                    machine. Approve only if you expect this request.
                  </T>
                </AlertDialogDescription>
                <div className="flex flex-wrap gap-1.5 pt-2" data-testid="agent-lend-approval-caps">
                  {agentLendApprovalSummary(approval, m).map((label) => (
                    <Badge key={label} variant="secondary">
                      {label}
                    </Badge>
                  ))}
                  {expiresAtMs === null ? null : (
                    <ApprovalCountdown key={approval.id} expiresAtMs={expiresAtMs} />
                  )}
                </div>
                {approval.body === null || approval.body.trim().length === 0 ? null : (
                  <div className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-md border bg-muted/40 px-3 py-2 text-left text-sm">
                    {approval.body}
                  </div>
                )}
              </AlertDialogHeader>
              {/* New buttons for each request: a press begun on one request cannot answer the next. */}
              <AlertDialogFooter key={approval.id}>
                <Button
                  variant="outline"
                  disabled={answering}
                  onClick={() => void respond(approval, false)}
                >
                  {answering && busy?.approved === false ? <T>Denying...</T> : <T>Deny</T>}
                </Button>
                <Button
                  disabled={answering || expired}
                  onClick={() => void respond(approval, true)}
                >
                  {answering && busy?.approved === true
                    ? m(msg("Approving..."))
                    : (approval.approveLabel ?? m(msg("Approve Lease")))}
                </Button>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogPopup>
      </AlertDialog>
    </DialogWindow>
  );
}
