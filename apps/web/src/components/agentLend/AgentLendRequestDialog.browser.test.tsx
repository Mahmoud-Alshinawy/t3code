import { AgentLendError, type AgentLendRequestLeaseResult } from "@t3tools/contracts/agentLend";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import {
  type AgentLendCancelLeaseRequestCommand,
  AgentLendRequestDialogView,
  type AgentLendRequestLeaseCommand,
  type AgentLendRequestTarget,
} from "./AgentLendRequestDialog";
import { agentLendAgentChoices } from "./agentLendPicker.logic";
import { makeAgent, makeLease, makePeer } from "./agentLendPicker.fixtures";

const environmentId = EnvironmentId.make("env-1");
const lease = makeLease();

function target(agent = makeAgent({ agent: "codex" })): AgentLendRequestTarget {
  return {
    friend: { peer: makePeer(), catalog: null },
    choice: agentLendAgentChoices([agent])[0]!,
    model: null,
  };
}

// Base UI's inert backdrop sits over the unstyled popup here, so clicks go straight to the DOM.
const press = (locator: ReturnType<typeof page.getByRole>) =>
  act(() => (locator.element() as HTMLElement).click());

function commands() {
  return {
    requestLease: vi.fn<AgentLendRequestLeaseCommand>(),
    cancelLeaseRequest: vi
      .fn<AgentLendCancelLeaseRequestCommand>()
      .mockResolvedValue(AsyncResult.success({ cancelled: true })),
  };
}

it("asks for a subscription lease and hands the approved instance back", async () => {
  const state = commands();
  const approved: AgentLendRequestLeaseResult = { lease, defaultModel: "gpt-5.5" };
  state.requestLease.mockResolvedValue(AsyncResult.success(approved));
  const onApproved = vi.fn();
  await using _ = await render(
    <AgentLendRequestDialogView
      {...state}
      open
      onOpenChange={() => {}}
      environmentId={environmentId}
      target={target()}
      borrowerDefaults={null}
      onApproved={onApproved}
    />,
  );

  await expect.element(page.getByText("Up to 66% of 5h available")).toBeVisible();
  await press(page.getByRole("group", { name: "5-hour cap" }).getByRole("button", { name: "50%" }));
  await press(page.getByRole("group", { name: "Weekly cap" }).getByRole("button", { name: "10%" }));
  await press(page.getByRole("button", { name: "4h" }));
  await press(page.getByRole("button", { name: "Request" }));

  await vi.waitFor(() => expect(onApproved).toHaveBeenCalledWith(approved));
  const input = state.requestLease.mock.calls[0]![0].input;
  expect(input).toMatchObject({
    peerId: "peer-alice",
    agent: "codex",
    fiveHourPct: 50,
    weeklyPct: 10,
    maxHours: 4,
  });
  expect(input.requestId).toMatch(/^t3-/);
  expect(input).not.toHaveProperty("maxUsd");
});

it("offers Codex a token cap instead of percentages", async () => {
  const state = commands();
  state.requestLease.mockResolvedValue(AsyncResult.success({ lease, defaultModel: "gpt-5.5" }));
  await using _ = await render(
    <AgentLendRequestDialogView
      {...state}
      open
      onOpenChange={() => {}}
      environmentId={environmentId}
      target={target()}
      borrowerDefaults={null}
      onApproved={() => {}}
    />,
  );
  await press(page.getByRole("switch", { name: "Cap by tokens instead of %" }));
  await press(page.getByRole("button", { name: "500k" }));
  await press(page.getByRole("button", { name: "Request" }));
  await vi.waitFor(() => expect(state.requestLease).toHaveBeenCalled());
  const input = state.requestLease.mock.calls[0]![0].input;
  expect(input).toMatchObject({ maxTokens: 500_000 });
  expect(input).not.toHaveProperty("fiveHourPct");
});

it("allows selecting None for the 5-hour cap", async () => {
  const state = commands();
  state.requestLease.mockResolvedValue(AsyncResult.success({ lease, defaultModel: "gpt-5.5" }));
  await using _ = await render(
    <AgentLendRequestDialogView
      {...state}
      open
      onOpenChange={() => {}}
      environmentId={environmentId}
      target={target()}
      borrowerDefaults={null}
      onApproved={() => {}}
    />,
  );
  await press(
    page.getByRole("group", { name: "5-hour cap" }).getByRole("button", { name: "None" }),
  );
  await press(page.getByRole("group", { name: "Weekly cap" }).getByRole("button", { name: "25%" }));
  await press(page.getByRole("button", { name: "Request" }));
  await vi.waitFor(() => expect(state.requestLease).toHaveBeenCalled());
  const input = state.requestLease.mock.calls[0]![0].input;
  expect(input).toMatchObject({ weeklyPct: 25 });
  expect(input).not.toHaveProperty("fiveHourPct");
});

it("asks a metered agent for a USD budget and a model", async () => {
  const state = commands();
  state.requestLease.mockResolvedValue(AsyncResult.success({ lease, defaultModel: "x" }));
  await using _ = await render(
    <AgentLendRequestDialogView
      {...state}
      open
      onOpenChange={() => {}}
      environmentId={environmentId}
      target={target(
        makeAgent({ agent: "opencode", quotaKind: "usd_tokens_turns", provider: "openrouter" }),
      )}
      borrowerDefaults={null}
      onApproved={() => {}}
    />,
  );
  await expect.element(page.getByRole("button", { name: "50%" })).not.toBeInTheDocument();
  await press(page.getByRole("button", { name: "$2.00" }));
  await page.getByLabelText("Model").fill("anthropic/claude-sonnet");
  await press(page.getByRole("button", { name: "Request" }));
  await vi.waitFor(() => expect(state.requestLease).toHaveBeenCalled());
  expect(state.requestLease.mock.calls[0]![0].input).toMatchObject({
    agent: "opencode",
    provider: "openrouter",
    model: "anthropic/claude-sonnet",
    maxUsd: 2,
  });
});

it("waits for the lender, and cancels the pending request", async () => {
  const state = commands();
  state.requestLease.mockReturnValue(new Promise(() => {}));
  await using _ = await render(
    <AgentLendRequestDialogView
      {...state}
      open
      onOpenChange={() => {}}
      environmentId={environmentId}
      target={target()}
      borrowerDefaults={null}
      onApproved={() => {}}
    />,
  );
  await press(page.getByRole("button", { name: "Request" }));
  await expect.element(page.getByText("Waiting for Alice to approve...")).toBeVisible();
  await press(page.getByRole("button", { name: "Cancel" }));
  const requestId = state.requestLease.mock.calls[0]![0].input.requestId;
  expect(state.cancelLeaseRequest).toHaveBeenCalledWith({ environmentId, input: { requestId } });
  await expect.element(page.getByRole("button", { name: "Request" })).toBeVisible();
});

it("shows the lender's denial and retries", async () => {
  const state = commands();
  state.requestLease.mockResolvedValueOnce(
    AsyncResult.failure(
      Cause.fail(
        new AgentLendError({
          operation: "requestLease",
          reason: "denied",
          message: "Alice is using it tonight.",
        }),
      ),
    ),
  );
  state.requestLease.mockResolvedValueOnce(AsyncResult.success({ lease, defaultModel: "gpt-5.5" }));
  const onApproved = vi.fn();
  await using _ = await render(
    <AgentLendRequestDialogView
      {...state}
      open
      onOpenChange={() => {}}
      environmentId={environmentId}
      target={target()}
      borrowerDefaults={null}
      onApproved={onApproved}
    />,
  );
  await press(page.getByRole("button", { name: "Request" }));
  await expect.element(page.getByText("Alice declined the request")).toBeVisible();
  await expect.element(page.getByText("Alice is using it tonight.")).toBeVisible();
  await press(page.getByRole("button", { name: "Retry" }));
  await vi.waitFor(() => expect(onApproved).toHaveBeenCalled());
});

it("cancels a waiting request when unmounted and ignores late approval", async () => {
  const state = commands();
  let resolveRequest:
    | ((value: Awaited<ReturnType<AgentLendRequestLeaseCommand>>) => void)
    | undefined;
  let capturedSignal: AbortSignal | undefined;
  state.requestLease.mockImplementationOnce((_args, options) => {
    capturedSignal = options?.signal;
    return new Promise((resolve) => {
      resolveRequest = resolve;
    });
  });
  const onApproved = vi.fn();
  const screen = await render(
    <AgentLendRequestDialogView
      {...state}
      open
      onOpenChange={() => {}}
      environmentId={environmentId}
      target={target()}
      borrowerDefaults={null}
      onApproved={onApproved}
    />,
  );
  await press(page.getByRole("button", { name: "Request" }));
  await expect.element(page.getByText("Waiting for Alice to approve...")).toBeVisible();
  const requestId = state.requestLease.mock.calls[0]![0].input.requestId;

  await screen.unmount();

  expect(state.cancelLeaseRequest).toHaveBeenCalledWith({ environmentId, input: { requestId } });
  await vi.waitFor(() => expect(capturedSignal?.aborted).toBe(true));
  resolveRequest?.(AsyncResult.success({ lease, defaultModel: "gpt-5.5" }));
  await Promise.resolve();
  expect(onApproved).not.toHaveBeenCalled();
});
