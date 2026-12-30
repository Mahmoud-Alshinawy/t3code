import { AgentLendOverview } from "@t3tools/contracts/agentLend";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { toastManager } from "../ui/toast";
import { type AgentLendCommands, AgentLendCommandsProvider } from "./AgentLendCommands";
import { AgentLendControlCenter } from "./AgentLendSettingsDetail";

const environmentId = EnvironmentId.make("local");
const decodeOverview = Schema.decodeUnknownSync(AgentLendOverview);

function fakeCommands() {
  const answer = () => vi.fn().mockResolvedValue(AsyncResult.success({}));
  return {
    installCli: answer(),
    init: answer(),
    controlDaemon: answer(),
    createInvite: answer(),
    joinPeer: answer(),
    pairBack: answer(),
    updatePeerTrust: answer(),
    removePeer: answer(),
    revokeLease: answer(),
    releaseLease: answer(),
    updateConfig: answer(),
    answerApproval: answer(),
    refresh: vi.fn(),
  };
}

let commands = fakeCommands();
const toasts = vi.spyOn(toastManager, "add");

const READY = {
  installed: true,
  version: "0.9.0",
  daemon: {
    running: true,
    serviceInstalled: false,
    listenAddress: "100.64.0.1:7777",
    spkiPin: "sha256/abc",
  },
  lenderConfig: {
    enabled: true,
    name: "Desk",
    reservePct: 25,
    shareUsageSummary: true,
    allowedOpenCodeProviders: ["openrouter"],
    approvalTimeoutSeconds: 120,
  },
  peers: [{ id: "peer-1", name: "Sam", role: "borrower", lan: "192.168.1.20:7777" }],
  activeLeases: [
    {
      leaseId: "lease-1",
      peerId: "peer-1",
      peerName: "Sam",
      agent: "claude",
      model: "sonnet",
      usedFiveHourPct: 4,
      fiveHourCapPct: 10,
    },
  ],
  doctor: [{ id: "daemon", label: "Daemon reachable", status: "warn", fix: "Restart it" }],
};

async function setup(overview: unknown) {
  await page.viewport(1100, 900);
  commands = fakeCommands();
  return decodeOverview(overview);
}

function detail(overview: AgentLendOverview, readOnly = false) {
  return (
    <AgentLendCommandsProvider commands={commands as unknown as AgentLendCommands}>
      <AgentLendControlCenter
        environmentId={environmentId}
        overview={overview}
        live={null}
        readOnly={readOnly}
      />
    </AgentLendCommandsProvider>
  );
}

describe("AgentLendSettingsDetail", () => {
  it("offers a one-click install when agent-lend is missing", async () => {
    const overview = await setup({ installed: false });
    await using _screen = await render(detail(overview));
    await userEvent.click(page.getByRole("button", { name: "Install agent-lend" }));
    expect(commands.installCli).toHaveBeenCalledWith({ environmentId, input: {} });
  });

  it("offers initialization when installed without a lender config", async () => {
    const overview = await setup({ installed: true });
    await using _screen = await render(detail(overview));
    await userEvent.click(page.getByRole("button", { name: "Initialize Agent-Lend" }));
    expect(commands.init).toHaveBeenCalledWith({ environmentId, input: { lend: true } });
  });

  it("controls the daemon and the login service", async () => {
    const overview = await setup(READY);
    await using _screen = await render(detail(overview));
    await expect.element(page.getByText("Running")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Restart" }));
    expect(commands.controlDaemon).toHaveBeenCalledWith({
      environmentId,
      input: { action: "restart" },
    });
    await userEvent.click(
      page.getByRole("switch", { name: "Start Agent-Lend automatically at login" }),
    );
    expect(commands.controlDaemon).toHaveBeenLastCalledWith({
      environmentId,
      input: { action: "install" },
    });
    await expect
      .element(page.getByRole("button", { name: "Copy security fingerprint" }))
      .toBeVisible();
  });

  it("shows a fresh invite once and joins with a pasted one", async () => {
    const overview = await setup(READY);
    commands.createInvite.mockResolvedValue(
      AsyncResult.success({ invite: "al1-secret-invite", expiresAt: null }),
    );
    commands.joinPeer.mockResolvedValue(
      AsyncResult.success({ id: "p2", name: "Kims-PC", pairing: { mutual: true } }),
    );
    await using _screen = await render(detail(overview));
    await userEvent.click(page.getByRole("button", { name: "Create invite" }));
    await expect
      .element(page.getByRole("textbox", { name: "Invite" }))
      .toHaveValue("al1-secret-invite");
    await expect.element(page.getByRole("button", { name: "Copy invite" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Done" }));

    await userEvent.click(page.getByRole("button", { name: "Join friend" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Invite" }), " al1-from-friend ");
    await userEvent.fill(page.getByRole("textbox", { name: "Nickname (optional)" }), "Kim");
    await userEvent.click(page.getByRole("button", { name: "Join", exact: true }));
    expect(commands.joinPeer).toHaveBeenCalledWith({
      environmentId,
      input: { invite: "al1-from-friend" },
    });
    await expect
      .poll(() => toasts.mock.calls.at(-1)?.[0])
      .toMatchObject({ type: "success", description: "You can both borrow from each other." });
  });

  it("offers to finish a pairing that only works one way", async () => {
    const overview = await setup({
      ...READY,
      activeLeases: [],
      peers: [{ id: "peer-9", name: "Sam", role: "lender", lan: "192.168.1.20:7777" }],
    });
    commands.pairBack.mockResolvedValue(
      AsyncResult.success({ mutual: false, reason: "friend_outdated", detail: "old" }),
    );
    await using _screen = await render(detail(overview));
    await userEvent.click(page.getByRole("button", { name: "Finish pairing" }));
    expect(commands.pairBack).toHaveBeenCalledWith({
      environmentId,
      input: { peerId: "peer-9" },
    });
    await expect
      .poll(() => toasts.mock.calls.at(-1)?.[0])
      .toMatchObject({
        type: "warning",
        description: expect.stringContaining("their agent-lend is an older version"),
      });
  });

  it("removes both directions of a friend, their access first", async () => {
    const overview = await setup({
      ...READY,
      peers: [
        { id: "as-lender", name: "Sam", role: "lender", spkiPin: "sha256:aa" },
        { id: "as-borrower", name: "Sam", role: "borrower" },
      ],
    });
    await using _screen = await render(detail(overview));
    await userEvent.click(page.getByRole("button", { name: "Remove" }));
    await userEvent.click(page.getByRole("alertdialog").getByRole("button", { name: "Remove" }));
    await expect.poll(() => commands.removePeer.mock.calls.length).toBe(2);
    expect(commands.removePeer.mock.calls.map(([call]) => call.input.peerId)).toEqual([
      "as-borrower",
      "as-lender",
    ]);
  });

  it("saves an auto-approve rule and confirms peer removal", async () => {
    const overview = await setup(READY);
    await using _screen = await render(detail(overview));
    await userEvent.click(page.getByRole("button", { name: "Auto-approve" }));
    await userEvent.click(page.getByRole("switch", { name: "Auto-approve requests from Sam" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Max hours" }), "3");
    await userEvent.fill(page.getByRole("textbox", { name: "Max weekly %" }), "15");
    await userEvent.click(page.getByRole("switch", { name: "Allow claude" }));
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    expect(commands.updatePeerTrust).toHaveBeenCalledWith({
      environmentId,
      input: {
        peerId: "peer-1",
        autoApprove: {
          enabled: true,
          maxHours: 3,
          maxFiveHourPct: null,
          maxWeeklyPct: 15,
          maxUsd: null,
          allowedAgents: ["claude"],
        },
      },
    });

    await userEvent.click(page.getByRole("button", { name: "Remove" }));
    expect(commands.removePeer).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("alertdialog").getByRole("button", { name: "Remove" }));
    expect(commands.removePeer).toHaveBeenCalledWith({
      environmentId,
      input: { peerId: "peer-1" },
    });
  });

  it("revokes a lent lease and updates the lending policy", async () => {
    const overview = await setup(READY);
    await using _screen = await render(detail(overview));
    await expect.element(page.getByText("4% / 10%")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Revoke" }));
    expect(commands.revokeLease).toHaveBeenCalledWith({
      environmentId,
      input: { leaseId: "lease-1" },
    });

    await userEvent.click(
      page.getByRole("switch", { name: "Share live usage with paired friends" }),
    );
    expect(commands.updateConfig).toHaveBeenLastCalledWith({
      environmentId,
      input: { lender: { shareUsageSummary: false } },
    });

    await userEvent.fill(page.getByRole("textbox", { name: "Safety reserve percent" }), "40");
    await userEvent.keyboard("{Enter}");
    expect(commands.updateConfig).toHaveBeenLastCalledWith({
      environmentId,
      input: { lender: { reservePct: 40 } },
    });

    await userEvent.click(page.getByRole("switch", { name: "Lend OpenCode Go" }));
    expect(commands.updateConfig).not.toHaveBeenCalledWith({
      environmentId,
      input: { lender: { openCodeGoEnabled: true } },
    });
    await userEvent.click(page.getByRole("button", { name: "I checked, lend OpenCode Go" }));
    expect(commands.updateConfig).toHaveBeenLastCalledWith({
      environmentId,
      input: { lender: { openCodeGoEnabled: true } },
    });
  });

  it("disables every write control when read-only", async () => {
    const overview = await setup(READY);
    await using _screen = await render(detail(overview, true));
    for (const name of ["Restart", "Stop", "Create invite", "Join friend", "Remove", "Revoke"]) {
      await expect.element(page.getByRole("button", { name, exact: true })).toBeDisabled();
    }
    await expect
      .element(page.getByRole("switch", { name: "Share live usage with paired friends" }))
      .toBeDisabled();
    await expect
      .element(page.getByRole("textbox", { name: "Safety reserve percent" }))
      .toBeDisabled();
  });
});
