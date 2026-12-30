import type {
  AgentLendBorrowerConfig,
  AgentLendCancelLeaseRequestInput,
  AgentLendRequestLeaseInput,
  AgentLendRequestLeaseResult,
} from "@t3tools/contracts/agentLend";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, Var } from "gt-react";
import { type RefObject, useEffect, useId, useRef, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { agentLendEnvironment } from "../../state/agentLend";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  type AgentLendAgentChoice,
  type AgentLendFriend,
  formatAgentLendTokens,
  formatAgentLendUsd,
  newAgentLendRequestId,
  resolveAgentLendPeerNickname,
} from "./agentLendPicker.logic";

/** What the picker asks to borrow: a friend's agent, optionally one of its models. */
export interface AgentLendRequestTarget {
  readonly friend: AgentLendFriend;
  readonly choice: AgentLendAgentChoice;
  readonly model: string | null;
}

const CUSTOM = "custom";
const NONE = "none";
const FIVE_HOUR_PRESETS = ["10", "25", "50"] as const;
const WEEKLY_PRESETS = ["10", "25", "50"] as const;
const DURATION_PRESETS = ["1", "2", "4"] as const;
const TOKEN_PRESETS = ["50000", "200000", "500000"] as const;
const USD_PRESETS = ["0.5", "1", "2", "5"] as const;

type Phase =
  | { readonly kind: "form" }
  | { readonly kind: "waiting"; readonly requestId: string }
  | { readonly kind: "failed"; readonly reason: string | null; readonly message: string };

/** A preset when the default is one, else the custom field holding it. */
function initialChoice(
  value: number | null | undefined,
  presets: ReadonlyArray<string>,
  fallback: string,
): { readonly preset: string; readonly custom: string } {
  if (value === null || value === undefined) return { preset: fallback, custom: "" };
  const text = String(value);
  return presets.includes(text) ? { preset: text, custom: "" } : { preset: CUSTOM, custom: text };
}

/** A positive number from a field, or null when it is empty or not one. */
function parsePositive(text: string): number | null {
  if (!text.trim()) return null;
  const value = Number(text);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function errorDetails(error: unknown): { reason: string | null; message: string | null } {
  if (typeof error !== "object" || error === null) return { reason: null, message: null };
  const reason =
    "_tag" in error && error._tag === "AgentLendError" && "reason" in error
      ? String(error.reason)
      : null;
  const message =
    "message" in error && typeof error.message === "string" && error.message.trim()
      ? error.message
      : null;
  return { reason, message };
}

interface AgentLendRequestDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly target: AgentLendRequestTarget;
  readonly borrowerDefaults: AgentLendBorrowerConfig | null;
  readonly onApproved: (result: AgentLendRequestLeaseResult) => void;
}

export type AgentLendRequestLeaseCommand = (
  call: { readonly environmentId: EnvironmentId; readonly input: AgentLendRequestLeaseInput },
  options: { readonly signal: AbortSignal },
) => Promise<AtomCommandResult<AgentLendRequestLeaseResult, unknown>>;

export type AgentLendCancelLeaseRequestCommand = (call: {
  readonly environmentId: EnvironmentId;
  readonly input: AgentLendCancelLeaseRequestInput;
}) => Promise<unknown>;

/** Asks a friend for a Proxy-Mode lease and waits for their answer. */
export function AgentLendRequestDialog(props: AgentLendRequestDialogProps) {
  const requestLease = useAtomCommand(agentLendEnvironment.requestLease, {
    reportFailure: false,
  });
  const cancelLeaseRequest = useAtomCommand(agentLendEnvironment.cancelLeaseRequest, {
    reportFailure: false,
  });
  return (
    <AgentLendRequestDialogView
      {...props}
      requestLease={requestLease}
      cancelLeaseRequest={cancelLeaseRequest}
    />
  );
}

interface PendingLeaseRequest {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly abort: AbortController;
  readonly cancel: AgentLendCancelLeaseRequestCommand;
}

function cancelPendingLeaseRequest(ref: RefObject<PendingLeaseRequest | null>) {
  const pending = ref.current;
  if (!pending) return;
  ref.current = null;
  void pending
    .cancel({
      environmentId: pending.environmentId,
      input: { requestId: pending.id },
    })
    .finally(() => pending.abort.abort());
}

export function AgentLendRequestDialogView({
  requestLease,
  cancelLeaseRequest,
  ...props
}: AgentLendRequestDialogProps & {
  readonly requestLease: AgentLendRequestLeaseCommand;
  readonly cancelLeaseRequest: AgentLendCancelLeaseRequestCommand;
}) {
  const gt = useGT();
  const formId = useId();
  const nicknames = useClientSettings((settings) => settings.agentLendPeerNicknames);
  const { friend, choice } = props.target;
  const nickname = resolveAgentLendPeerNickname(friend.peer.name, nicknames);
  const friendName = nickname ?? friend.peer.name;
  const defaults = props.borrowerDefaults;
  const subscription = choice.subscription;
  const offersTokenCap = choice.agent.agent === "codex";

  const pendingRequest = useRef<PendingLeaseRequest | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- withdraws an in-flight agent-lend lease request if the dialog closes or unmounts
  useEffect(() => {
    if (!props.open) cancelPendingLeaseRequest(pendingRequest);
    return () => cancelPendingLeaseRequest(pendingRequest);
  }, [props.open]);

  const fiveHourInitial = initialChoice(defaults?.defaultFiveHourPct, FIVE_HOUR_PRESETS, "25");
  const [fiveHour, setFiveHour] = useState(fiveHourInitial.preset);
  const [customFiveHour, setCustomFiveHour] = useState(fiveHourInitial.custom);
  const weeklyInitial = initialChoice(defaults?.defaultWeeklyPct, WEEKLY_PRESETS, NONE);
  const [weekly, setWeekly] = useState(weeklyInitial.preset);
  const [customWeekly, setCustomWeekly] = useState(weeklyInitial.custom);
  const tokenInitial = initialChoice(defaults?.defaultMaxTokens, TOKEN_PRESETS, "200000");
  const [useTokenCap, setUseTokenCap] = useState(false);
  const [tokens, setTokens] = useState(
    tokenInitial.preset === CUSTOM ? "200000" : tokenInitial.preset,
  );
  const usdInitial = initialChoice(defaults?.defaultMaxUsd, USD_PRESETS, "1");
  const [usd, setUsd] = useState(usdInitial.preset);
  const [customUsd, setCustomUsd] = useState(usdInitial.custom);
  const durationInitial = initialChoice(defaults?.defaultMaxHours, DURATION_PRESETS, "2");
  const [duration, setDuration] = useState(durationInitial.preset);
  const [customHours, setCustomHours] = useState(durationInitial.custom);
  const [model, setModel] = useState(
    props.target.model ?? choice.models.find((entry) => entry.isDefault)?.id ?? "",
  );
  const [phase, setPhase] = useState<Phase>({ kind: "form" });

  const fiveHourPct =
    fiveHour === NONE ? null : parsePositive(fiveHour === CUSTOM ? customFiveHour : fiveHour);
  const weeklyPct =
    weekly === NONE ? null : parsePositive(weekly === CUSTOM ? customWeekly : weekly);
  const maxTokens = parsePositive(tokens);
  const maxUsd = parsePositive(usd === CUSTOM ? customUsd : usd);
  const maxHours = parsePositive(duration === CUSTOM ? customHours : duration);
  const fiveHourValid = fiveHour === NONE || (fiveHourPct !== null && fiveHourPct <= 100);
  const weeklyValid = weekly === NONE || (weeklyPct !== null && weeklyPct <= 100);
  const capValid = subscription
    ? useTokenCap && offersTokenCap
      ? maxTokens !== null
      : fiveHourValid && weeklyValid
    : maxUsd !== null;
  const canSubmit = capValid && maxHours !== null && phase.kind !== "waiting";

  const usage = choice.agent.usage;
  const reserve = usage?.reservePct ?? null;
  const fiveHourHeadroom =
    usage?.fiveHourPct != null
      ? Math.max(0, Math.round(100 - usage.fiveHourPct - (reserve ?? 0)))
      : null;
  const overHeadroom =
    subscription &&
    !useTokenCap &&
    fiveHourHeadroom !== null &&
    fiveHourPct !== null &&
    fiveHourPct > fiveHourHeadroom;

  const buildInput = (requestId: string): AgentLendRequestLeaseInput => {
    const trimmedModel = model.trim();
    return {
      peerId: friend.peer.id,
      agent: choice.agent.agent,
      ...(choice.provider ? { provider: choice.provider } : {}),
      ...(trimmedModel ? { model: trimmedModel } : {}),
      ...(subscription
        ? useTokenCap && offersTokenCap && maxTokens !== null
          ? { maxTokens }
          : {
              ...(fiveHourPct !== null ? { fiveHourPct } : {}),
              ...(weeklyPct !== null ? { weeklyPct } : {}),
            }
        : maxUsd !== null
          ? { maxUsd }
          : {}),
      ...(maxHours !== null ? { maxHours } : {}),
      requestId,
    };
  };

  const submit = async () => {
    if (!canSubmit) return;
    const requestId = newAgentLendRequestId();
    const abort = new AbortController();
    pendingRequest.current = {
      id: requestId,
      environmentId: props.environmentId,
      abort,
      cancel: cancelLeaseRequest,
    };
    setPhase({ kind: "waiting", requestId });
    const result = await requestLease(
      { environmentId: props.environmentId, input: buildInput(requestId) },
      { signal: abort.signal },
    );
    // A cancelled or replaced request settles late; only the current one moves the dialog.
    if (pendingRequest.current?.id !== requestId) return;
    pendingRequest.current = null;
    if (result._tag === "Success") {
      props.onApproved(result.value);
      return;
    }
    const details = errorDetails(squashAtomCommandFailure(result));
    setPhase({
      kind: "failed",
      reason: details.reason,
      message: details.message ?? gt`The request could not be sent.`,
    });
  };

  const cancelPending = () => {
    cancelPendingLeaseRequest(pendingRequest);
  };

  const close = () => {
    cancelPending();
    props.onOpenChange(false);
  };

  const failureTitle =
    phase.kind !== "failed"
      ? null
      : phase.reason === "denied"
        ? gt`${{ friend: friendName }} declined the request`
        : phase.reason === "timeout"
          ? gt`${{ friend: friendName }} did not answer in time`
          : gt`The request failed`;

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open) close();
        else props.onOpenChange(true);
      }}
    >
      <DialogPopup className="max-w-md" data-model-picker-option-menu="true">
        <DialogHeader>
          <DialogTitle>
            <T>
              Borrow <Var>{choice.label}</Var> from <Var>{friendName}</Var>
            </T>
          </DialogTitle>
          {nickname ? <p className="text-xs text-muted-foreground">{friend.peer.name}</p> : null}
          <DialogDescription>
            {subscription ? (
              <T>
                Runs on their subscription through Agent-Lend's proxy. They see and approve the cap
                first.
              </T>
            ) : (
              <T>Billed to their API account up to the budget you set. They approve it first.</T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {phase.kind === "waiting" ? (
            <div
              className="flex flex-col items-center gap-3 py-6 text-center"
              role="status"
              aria-live="polite"
            >
              <Spinner />
              <p className="text-sm">
                <T>
                  Waiting for <Var>{friendName}</Var> to approve...
                </T>
              </p>
            </div>
          ) : (
            <form
              id={formId}
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              {usage ? (
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  {usage.fiveHourPct !== null ? (
                    <Badge variant="outline" size="sm">
                      {gt`5h ${{ used: Math.round(usage.fiveHourPct) }}% used`}
                    </Badge>
                  ) : null}
                  {usage.weeklyPct !== null ? (
                    <Badge variant="outline" size="sm">
                      {gt`Weekly ${{ used: Math.round(usage.weeklyPct) }}% used`}
                    </Badge>
                  ) : null}
                  {reserve !== null ? (
                    <Badge variant="outline" size="sm">
                      {gt`Keeps ${{ reserve: Math.round(reserve) }}% of 5h in reserve`}
                    </Badge>
                  ) : null}
                  {fiveHourHeadroom !== null ? (
                    <span data-agent-lend-headroom>
                      {gt`Up to ${{ headroom: fiveHourHeadroom }}% of 5h available`}
                    </span>
                  ) : null}
                </div>
              ) : null}

              {subscription ? (
                <>
                  {offersTokenCap ? (
                    <div className="flex items-center justify-between gap-3">
                      <Label htmlFor={`${formId}-token-cap`}>
                        <T>Cap by tokens instead of %</T>
                      </Label>
                      <Switch
                        id={`${formId}-token-cap`}
                        size="sm"
                        checked={useTokenCap}
                        onCheckedChange={(checked) => setUseTokenCap(checked)}
                      />
                    </div>
                  ) : null}
                  {useTokenCap && offersTokenCap ? (
                    <div className="grid gap-1.5">
                      <Label>
                        <T>Token cap</T>
                      </Label>
                      <ToggleGroup
                        aria-label={gt`Token cap`}
                        variant="segmented"
                        value={[tokens]}
                        onValueChange={(next) => {
                          if (next[0]) setTokens(next[0]);
                        }}
                      >
                        {TOKEN_PRESETS.map((preset) => (
                          <Toggle key={preset} value={preset}>
                            {formatAgentLendTokens(Number(preset))}
                          </Toggle>
                        ))}
                      </ToggleGroup>
                    </div>
                  ) : (
                    <>
                      <div className="grid gap-1.5">
                        <Label>
                          <T>5-hour cap</T>
                        </Label>
                        <ToggleGroup
                          aria-label={gt`5-hour cap`}
                          variant="segmented"
                          value={[fiveHour]}
                          onValueChange={(next) => {
                            if (next[0]) setFiveHour(next[0]);
                          }}
                        >
                          <Toggle value={NONE}>
                            <T context="no 5-hour quota cap on a borrowed lease">None</T>
                          </Toggle>
                          {FIVE_HOUR_PRESETS.map((preset) => (
                            <Toggle key={preset} value={preset}>
                              {`${preset}%`}
                            </Toggle>
                          ))}
                          <Toggle value={CUSTOM}>
                            <T context="a value the user types instead of a preset">Custom</T>
                          </Toggle>
                        </ToggleGroup>
                        {fiveHour === CUSTOM ? (
                          <Input
                            type="number"
                            min={1}
                            max={100}
                            size="sm"
                            aria-label={gt`Custom 5-hour cap (%)`}
                            placeholder="15"
                            value={customFiveHour}
                            onChange={(event) => setCustomFiveHour(event.target.value)}
                          />
                        ) : null}
                        {overHeadroom ? (
                          <p className="text-xs text-warning-foreground">
                            <T>
                              More than <Var>{friendName}</Var> has left before their reserve; they
                              may approve less.
                            </T>
                          </p>
                        ) : null}
                      </div>
                      <div className="grid gap-1.5">
                        <Label>
                          <T>Weekly cap</T>
                        </Label>
                        <ToggleGroup
                          aria-label={gt`Weekly cap`}
                          variant="segmented"
                          value={[weekly]}
                          onValueChange={(next) => {
                            if (next[0]) setWeekly(next[0]);
                          }}
                        >
                          <Toggle value={NONE}>
                            <T context="no weekly quota cap on a borrowed lease">None</T>
                          </Toggle>
                          {WEEKLY_PRESETS.map((preset) => (
                            <Toggle key={preset} value={preset}>
                              {`${preset}%`}
                            </Toggle>
                          ))}
                          <Toggle value={CUSTOM}>
                            <T context="a value the user types instead of a preset">Custom</T>
                          </Toggle>
                        </ToggleGroup>
                        {weekly === CUSTOM ? (
                          <Input
                            type="number"
                            min={1}
                            max={100}
                            size="sm"
                            aria-label={gt`Custom weekly cap (%)`}
                            placeholder="15"
                            value={customWeekly}
                            aria-invalid={!weeklyValid}
                            onChange={(event) => setCustomWeekly(event.target.value)}
                          />
                        ) : null}
                      </div>
                    </>
                  )}
                </>
              ) : (
                <div className="grid gap-1.5">
                  <Label>
                    <T>Budget</T>
                  </Label>
                  <ToggleGroup
                    aria-label={gt`Budget`}
                    variant="segmented"
                    value={[usd]}
                    onValueChange={(next) => {
                      if (next[0]) setUsd(next[0]);
                    }}
                  >
                    {USD_PRESETS.map((preset) => (
                      <Toggle key={preset} value={preset}>
                        {formatAgentLendUsd(Number(preset))}
                      </Toggle>
                    ))}
                    <Toggle value={CUSTOM}>
                      <T context="a value the user types instead of a preset">Custom</T>
                    </Toggle>
                  </ToggleGroup>
                  {usd === CUSTOM ? (
                    <Input
                      type="number"
                      min={0.01}
                      step={0.01}
                      size="sm"
                      aria-label={gt`Custom budget (USD)`}
                      placeholder="3.00"
                      value={customUsd}
                      onChange={(event) => setCustomUsd(event.target.value)}
                    />
                  ) : null}
                </div>
              )}

              {!subscription || choice.models.length > 0 ? (
                <div className="grid gap-1.5">
                  <Label htmlFor={`${formId}-model`}>
                    <T>Model</T>
                  </Label>
                  <Input
                    id={`${formId}-model`}
                    size="sm"
                    list={`${formId}-models`}
                    placeholder={gt`Lender's default`}
                    value={model}
                    onChange={(event) => setModel(event.target.value)}
                  />
                  <datalist id={`${formId}-models`}>
                    {choice.models.map((entry) => (
                      <option key={entry.id} value={entry.id}>
                        {entry.label ?? entry.id}
                      </option>
                    ))}
                  </datalist>
                </div>
              ) : null}

              <div className="grid gap-1.5">
                <Label>
                  <T>Duration</T>
                </Label>
                <ToggleGroup
                  aria-label={gt`Duration`}
                  variant="segmented"
                  value={[duration]}
                  onValueChange={(next) => {
                    if (next[0]) setDuration(next[0]);
                  }}
                >
                  {DURATION_PRESETS.map((preset) => (
                    <Toggle key={preset} value={preset}>
                      {gt`${{ hours: preset }}h`}
                    </Toggle>
                  ))}
                  <Toggle value={CUSTOM}>
                    <T context="a value the user types instead of a preset">Custom</T>
                  </Toggle>
                </ToggleGroup>
                {duration === CUSTOM ? (
                  <Input
                    type="number"
                    min={0.25}
                    step={0.25}
                    size="sm"
                    aria-label={gt`Custom duration (hours)`}
                    placeholder="8"
                    value={customHours}
                    onChange={(event) => setCustomHours(event.target.value)}
                  />
                ) : null}
              </div>

              {phase.kind === "failed" ? (
                <Alert variant="error" role="alert">
                  <AlertTitle>{failureTitle}</AlertTitle>
                  <AlertDescription>{phase.message}</AlertDescription>
                </Alert>
              ) : null}
            </form>
          )}
        </DialogPanel>
        <DialogFooter variant="bare">
          {phase.kind === "waiting" ? (
            <Button
              variant="outline"
              onClick={() => {
                cancelPending();
                setPhase({ kind: "form" });
              }}
            >
              <T>Cancel</T>
            </Button>
          ) : (
            <>
              <Button variant="outline" onClick={close}>
                <T>Cancel</T>
              </Button>
              <Button type="submit" form={formId} disabled={!canSubmit}>
                {phase.kind === "failed" ? <T>Retry</T> : <T>Request</T>}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
