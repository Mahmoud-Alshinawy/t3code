import "~/index.css";

import type { AgentLendPendingApproval } from "@t3tools/contracts/agentLend";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { toastManager } from "../ui/toast";
import { type AgentLendAnswerApproval, AgentLendApprovalPrompt } from "./AgentLendApprovalHost";

const NOW_MS = Date.parse("2026-12-17T12:00:00.000Z");
const at = (offsetMs: number) => new Date(NOW_MS + offsetMs).toISOString();

/** Freezes `Date` for one test; timers keep running. */
function frozenClock(): Disposable {
  vi.setSystemTime(NOW_MS);
  return { [Symbol.dispose]: () => vi.useRealTimers() };
}

function approval(overrides: Partial<AgentLendPendingApproval> = {}): AgentLendPendingApproval {
  return {
    id: "approval-1",
    peerId: "peer-1",
    peerName: "Bob",
    agent: "claude",
    provider: "anthropic",
    mode: null,
    model: "sonnet",
    weeklyPct: 10,
    fiveHourPct: 25,
    maxUsd: null,
    maxTokens: null,
    durationSeconds: 2 * 60 * 60,
    expiresAt: at(5 * 60_000),
    body: "Bob asks to borrow Claude.\nYour weekly reserve stays at 20%.",
    approveLabel: null,
    ...overrides,
  };
}

const succeed: AgentLendAnswerApproval = async () => AsyncResult.success(undefined);

/** Mounts with nothing pending, as the app does, then delivers `approvals` from the feed. */
async function renderPrompt(
  approvals: ReadonlyArray<AgentLendPendingApproval>,
  answer: AgentLendAnswerApproval = succeed,
) {
  const spy = vi.fn(answer);
  const screen = await render(<AgentLendApprovalPrompt approvals={[]} answer={spy} />);
  const deliver = (next: ReadonlyArray<AgentLendPendingApproval>) =>
    act(() => screen.rerender(<AgentLendApprovalPrompt approvals={next} answer={spy} />));
  await deliver(approvals);
  return { screen, answer: spy, deliver };
}

describe("AgentLendApprovalPrompt", () => {
  it("shows nothing without a pending approval", async () => {
    const { screen } = await renderPrompt([]);
    await using _screen = screen;
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("shows the request's caps and safety text, and approves it", async () => {
    using _clock = frozenClock();
    const { screen, answer } = await renderPrompt([approval()]);
    await using _screen = screen;
    await expect.element(page.getByText("Lease request from Bob")).toBeInTheDocument();
    const caps = page.getByTestId("agent-lend-approval-caps");
    for (const label of [
      "Claude · anthropic · sonnet",
      "25% of 5h",
      "10% of weekly",
      "for 2h 0m",
      "Expires in 5m",
    ]) {
      await expect.element(caps.getByText(label, { exact: true })).toBeInTheDocument();
    }
    // The lender's warning keeps its line breaks.
    const body = page.getByText(/Your weekly reserve stays at 20%\./);
    expect(body.element().textContent).toBe(
      "Bob asks to borrow Claude.\nYour weekly reserve stays at 20%.",
    );
    expect(getComputedStyle(body.element()).whiteSpace).toBe("pre-wrap");
    await page.getByRole("button", { name: "Approve Lease" }).click();
    expect(answer).toHaveBeenCalledWith("approval-1", true);
  });

  it("uses the lender's approve label and denies", async () => {
    const { screen, answer } = await renderPrompt([
      approval({ approveLabel: "Approve OpenCode Go (USD billed)" }),
    ]);
    await using _screen = screen;
    await expect
      .element(page.getByRole("button", { name: "Approve OpenCode Go (USD billed)" }))
      .toBeInTheDocument();
    await page.getByRole("button", { name: "Deny" }).click();
    expect(answer).toHaveBeenCalledWith("approval-1", false);
  });

  it("disables both answers while one is in flight", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => (finish = resolve));
    const { screen } = await renderPrompt([approval()], async () => {
      await pending;
      return AsyncResult.success(undefined);
    });
    await using _screen = screen;
    await page.getByRole("button", { name: "Deny" }).click();
    await expect.element(page.getByRole("button", { name: "Denying..." })).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Approve Lease" })).toBeDisabled();
    await act(() => finish());
    await expect.element(page.getByRole("button", { name: "Deny" })).toBeEnabled();
  });

  it("reports a failed answer", async () => {
    using _clock = frozenClock();
    const addToast = vi.spyOn(toastManager, "add");
    using _restore = { [Symbol.dispose]: () => addToast.mockRestore() };
    const { screen } = await renderPrompt([approval()], async () =>
      AsyncResult.failure(Cause.fail(new Error("lender offline"))),
    );
    await using _screen = screen;
    await page.getByRole("button", { name: "Approve Lease" }).click();
    await vi.waitFor(() =>
      expect(addToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error", title: "Could not approve the lease" }),
      ),
    );
  });

  it("asks one request at a time and moves to the next", async () => {
    const carol = approval({ id: "approval-2", peerName: "Carol" });
    const { screen, deliver } = await renderPrompt([approval(), carol]);
    await using _screen = screen;
    await expect.element(page.getByText("Lease request from Bob")).toBeInTheDocument();
    await expect.element(page.getByText("1 of 2")).toBeInTheDocument();
    await deliver([carol]);
    await expect.element(page.getByText("Lease request from Carol")).toBeInTheDocument();
    await expect.element(page.getByText("1 of 2")).not.toBeInTheDocument();
  });

  it("refuses to approve an expired request", async () => {
    using _clock = frozenClock();
    const { screen } = await renderPrompt([approval({ expiresAt: at(-1_000) })]);
    await using _screen = screen;
    await expect.element(page.getByText("Expired")).toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Approve Lease" })).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Deny" })).toBeEnabled();
  });

  it("notifies once per request that arrives while the window is unfocused", async () => {
    const shown: string[] = [];
    vi.stubGlobal(
      "Notification",
      class {
        static permission = "granted";
        onclick: (() => void) | null = null;
        constructor(title: string) {
          shown.push(title);
        }
        close() {}
      },
    );
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    using _restore = {
      [Symbol.dispose]: () => {
        hasFocus.mockRestore();
        vi.unstubAllGlobals();
      },
    };
    const { screen, deliver } = await renderPrompt([approval()]);
    await using _screen = screen;
    await expect.element(page.getByText("Lease request from Bob")).toBeInTheDocument();
    await deliver([approval(), approval({ id: "approval-2", peerName: "Carol" })]);
    await vi.waitFor(() =>
      expect(shown).toEqual(["Lease request from Bob", "Lease request from Carol"]),
    );
  });

  it("does not notify without permission", async () => {
    const construct = vi.fn();
    vi.stubGlobal(
      "Notification",
      class {
        static permission = "default";
        constructor() {
          construct();
        }
      },
    );
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    using _restore = {
      [Symbol.dispose]: () => {
        hasFocus.mockRestore();
        vi.unstubAllGlobals();
      },
    };
    const { screen } = await renderPrompt([approval()]);
    await using _screen = screen;
    await expect.element(page.getByText("Lease request from Bob")).toBeInTheDocument();
    expect(construct).not.toHaveBeenCalled();
  });
});
