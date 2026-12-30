import type { AgentLendPeer, AgentLendPeerAutoApprove } from "@t3tools/contracts/agentLend";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogDescription,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { useAgentLendCommands } from "./AgentLendCommands";
import {
  AGENT_LEND_KNOWN_AGENTS,
  commandFailureMessage,
  formatOptionalNumber,
  parseOptionalNumber,
} from "./AgentLendSettingsDetail.logic";

interface TrustDraft {
  readonly enabled: boolean;
  readonly maxHours: string;
  readonly maxFiveHourPct: string;
  readonly maxWeeklyPct: string;
  readonly maxUsd: string;
  readonly allowedAgents: ReadonlyArray<string>;
}

function draftFromRule(rule: AgentLendPeerAutoApprove | null): TrustDraft {
  return {
    enabled: rule?.enabled ?? false,
    maxHours: formatOptionalNumber(rule?.maxHours),
    maxFiveHourPct: formatOptionalNumber(rule?.maxFiveHourPct),
    maxWeeklyPct: formatOptionalNumber(rule?.maxWeeklyPct),
    maxUsd: formatOptionalNumber(rule?.maxUsd),
    allowedAgents: rule?.allowedAgents ?? [],
  };
}

/** Builds the rule to save, or the name of the first field that does not parse. */
function buildAutoApproveRule(
  draft: TrustDraft,
  previous: AgentLendPeerAutoApprove | null,
):
  | { readonly ok: true; readonly rule: AgentLendPeerAutoApprove }
  | { readonly ok: false; readonly field: keyof TrustDraft } {
  const maxHours = parseOptionalNumber(draft.maxHours, { min: 0 });
  if (maxHours === "invalid") return { ok: false, field: "maxHours" };
  const maxFiveHourPct = parseOptionalNumber(draft.maxFiveHourPct, { min: 0, max: 100 });
  if (maxFiveHourPct === "invalid") return { ok: false, field: "maxFiveHourPct" };
  const maxWeeklyPct = parseOptionalNumber(draft.maxWeeklyPct, { min: 0, max: 100 });
  if (maxWeeklyPct === "invalid") return { ok: false, field: "maxWeeklyPct" };
  const maxUsd = parseOptionalNumber(draft.maxUsd, { min: 0 });
  if (maxUsd === "invalid") return { ok: false, field: "maxUsd" };
  return {
    ok: true,
    rule: {
      enabled: draft.enabled,
      maxHours,
      maxFiveHourPct,
      maxWeeklyPct,
      maxUsd,
      ...(previous?.maxTurns === undefined ? {} : { maxTurns: previous.maxTurns }),
      allowedAgents: [...draft.allowedAgents],
    },
  };
}

export function AgentLendPeerTrustDialog({
  environmentId,
  peer,
  targetPeerIds,
  open,
  onOpenChange,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly peer: AgentLendPeer;
  readonly targetPeerIds?: ReadonlyArray<string>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{gt`Auto-approve ${{ peer: peer.name }}`}</DialogTitle>
          <DialogDescription>
            <T>
              Requests inside these limits start without asking you. Leave a limit blank for no
              limit; anything bigger still waits for your approval.
            </T>
          </DialogDescription>
        </DialogHeader>
        {open ? (
          <PeerTrustForm
            key={peer.id}
            environmentId={environmentId}
            peer={peer}
            targetPeerIds={targetPeerIds}
            readOnly={readOnly}
            onDone={() => onOpenChange(false)}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function PeerTrustForm({
  environmentId,
  peer,
  targetPeerIds,
  readOnly,
  onDone,
}: {
  readonly environmentId: EnvironmentId;
  readonly peer: AgentLendPeer;
  readonly targetPeerIds?: ReadonlyArray<string> | undefined;
  readonly readOnly: boolean;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const { updatePeerTrust } = useAgentLendCommands();
  const [draft, setDraft] = useState<TrustDraft>(() => draftFromRule(peer.autoApprove));
  const [invalidField, setInvalidField] = useState<keyof TrustDraft | null>(null);
  const [saving, setSaving] = useState(false);

  const agentOptions = [
    ...new Set<string>([...AGENT_LEND_KNOWN_AGENTS, ...(peer.autoApprove?.allowedAgents ?? [])]),
  ];
  const disabled = readOnly || saving;

  const setField = (
    field: Exclude<keyof TrustDraft, "enabled" | "allowedAgents">,
    value: string,
  ) => {
    setInvalidField(null);
    setDraft((previous) => ({ ...previous, [field]: value }));
  };

  const toggleAgent = (agent: string, checked: boolean) => {
    setDraft((previous) => ({
      ...previous,
      allowedAgents: checked
        ? [...previous.allowedAgents.filter((existing) => existing !== agent), agent]
        : previous.allowedAgents.filter((existing) => existing !== agent),
    }));
  };

  const save = async () => {
    const built = buildAutoApproveRule(draft, peer.autoApprove);
    if (!built.ok) {
      setInvalidField(built.field);
      return;
    }
    setSaving(true);
    const ids = targetPeerIds && targetPeerIds.length > 0 ? targetPeerIds : [peer.id];
    let lastResult = await updatePeerTrust({
      environmentId,
      input: { peerId: ids[0]!, autoApprove: built.rule },
    });
    for (const peerId of ids.slice(1)) {
      if (lastResult._tag !== "Success") break;
      lastResult = await updatePeerTrust({
        environmentId,
        input: { peerId, autoApprove: built.rule },
      });
    }
    const result = lastResult;
    setSaving(false);
    const failure = commandFailureMessage(result, gt`The auto-approve rule was not saved.`);
    if (failure !== null) {
      toastManager.add({
        type: "error",
        title: gt`Could not save auto-approve`,
        description: failure,
      });
      return;
    }
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Auto-approve saved for ${{ peer: peer.name }}`,
      });
      onDone();
    }
  };

  const numberField = (
    field: Exclude<keyof TrustDraft, "enabled" | "allowedAgents">,
    label: string,
    placeholder: string,
  ) => (
    <label className="block space-y-1.5">
      <span className="block text-xs font-medium text-foreground">{label}</span>
      <Input
        size="sm"
        inputMode="decimal"
        value={draft[field]}
        placeholder={placeholder}
        disabled={disabled}
        aria-invalid={invalidField === field || undefined}
        onChange={(event) => setField(field, event.currentTarget.value)}
      />
    </label>
  );

  return (
    <>
      <DialogPanel>
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm text-foreground">
              <T>Approve matching requests automatically</T>
            </span>
            <Switch
              checked={draft.enabled}
              disabled={disabled}
              aria-label={gt`Auto-approve requests from ${{ peer: peer.name }}`}
              onCheckedChange={(checked) =>
                setDraft((previous) => ({ ...previous, enabled: Boolean(checked) }))
              }
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            {numberField("maxHours", gt`Max hours`, gt`No limit`)}
            {numberField("maxUsd", gt`Max USD`, gt`No limit`)}
            {numberField("maxFiveHourPct", gt`Max 5-hour %`, gt`No limit`)}
            {numberField("maxWeeklyPct", gt`Max weekly %`, gt`No limit`)}
          </div>
          {invalidField !== null ? (
            <p role="alert" className="text-xs text-destructive-foreground">
              <T>Enter a number, or leave the field blank. Percentages go from 0 to 100.</T>
            </p>
          ) : null}
          <fieldset className="space-y-2">
            <legend className="text-xs font-medium text-foreground">
              <T>Allowed agents (none selected allows every agent)</T>
            </legend>
            <div className="grid grid-cols-2 gap-2">
              {agentOptions.map((agent) => (
                <label key={agent} className="flex items-center justify-between gap-2 text-sm">
                  <code className="truncate text-xs">{agent}</code>
                  <Switch
                    checked={draft.allowedAgents.includes(agent)}
                    disabled={disabled}
                    aria-label={gt`Allow ${{ agent }}`}
                    onCheckedChange={(checked) => toggleAgent(agent, Boolean(checked))}
                  />
                </label>
              ))}
            </div>
          </fieldset>
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={onDone}>
          <T>Cancel</T>
        </Button>
        <Button disabled={disabled} aria-busy={saving} onClick={() => void save()}>
          <T>Save</T>
        </Button>
      </DialogFooter>
    </>
  );
}
