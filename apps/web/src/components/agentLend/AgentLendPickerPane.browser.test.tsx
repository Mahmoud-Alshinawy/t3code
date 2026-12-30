import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AgentLendPickerPaneView, type AgentLendPickerPaneViewProps } from "./AgentLendPickerPane";
import { agentLendFriends } from "./agentLendPicker.logic";
import { makeAgent, makeCatalog, makeLease, makePeer } from "./agentLendPicker.fixtures";

const lease = makeLease();

function paneProps(overrides: Partial<AgentLendPickerPaneViewProps> = {}) {
  return {
    environmentId: null,
    activeInstanceId: lease.instanceId,
    lockedProvider: null,
    modelOptionsByInstance: new Map(),
    searchInputRef: { current: null },
    loading: false,
    installed: true,
    refreshing: false,
    leases: [lease],
    friends: agentLendFriends(
      [makePeer({ id: "peer-bob", name: "Bob" })],
      [
        makeCatalog({
          agents: [
            makeAgent(),
            makeAgent({
              agent: "opencode",
              quotaKind: "usd_tokens_turns",
              proxyProviders: ["openrouter"],
              usage: null,
            }),
          ],
        }),
      ],
    ),
    onInstanceModelChange: vi.fn<(instanceId: ProviderInstanceId, model: string) => void>(),
    onReleaseLease: vi.fn(),
    onRefresh: vi.fn(),
    onRequest: vi.fn(),
    onRequestClose: vi.fn(),
    ...overrides,
  } satisfies AgentLendPickerPaneViewProps;
}

it("lists active leases with their spend and switches the thread to one", async () => {
  const props = paneProps({ activeInstanceId: "codex" as ProviderInstanceId });
  await using screen = await render(<AgentLendPickerPaneView {...props} />);

  const row = screen.getByRole("button", { name: "Codex from Alice" });
  await expect.element(row).toHaveAttribute("aria-pressed", "false");
  await expect.element(screen.getByText("14% / 25% 5h")).toBeVisible();
  await row.click();
  expect(props.onInstanceModelChange).toHaveBeenCalledWith(lease.instanceId, "gpt-5.5");

  await screen.getByRole("button", { name: "Release lease from Alice" }).click();
  expect(props.onReleaseLease).toHaveBeenCalledWith(lease);
});

it("checks the lease the thread runs on", async () => {
  await using screen = await render(<AgentLendPickerPaneView {...paneProps()} />);
  await expect
    .element(screen.getByRole("button", { name: "Codex from Alice" }))
    .toHaveAttribute("aria-pressed", "true");
});

it("expands a friend into their agents and requests one", async () => {
  const props = paneProps();
  await using screen = await render(<AgentLendPickerPaneView {...props} />);

  await expect.element(screen.getByText("Bob")).toBeVisible();
  await expect.element(screen.getByText("Offline")).toBeVisible();
  const alice = screen.getByRole("button", { name: /Alice/, expanded: false });
  await alice.click();
  await expect
    .element(screen.getByRole("button", { name: "Request Claude from Alice" }))
    .toBeVisible();
  await expect.element(screen.getByRole("img", { name: "14% of 5h used" })).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Request OpenCode (openrouter) from Alice" }).click();
  expect(props.onRequest).toHaveBeenCalledWith(
    expect.objectContaining({
      model: null,
      choice: expect.objectContaining({ key: "opencode:openrouter", subscription: false }),
    }),
  );
});

it("filters leases, friends and agents by the search", async () => {
  await using screen = await render(<AgentLendPickerPaneView {...paneProps()} />);
  await screen.getByRole("searchbox", { name: "Search Agent-Lend" }).fill("opencode");
  await expect.element(screen.getByText("Bob")).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Request OpenCode (openrouter) from Alice" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Request Claude from Alice" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Codex from Alice" }))
    .not.toBeInTheDocument();
});

it("disables agents another provider's thread cannot switch to", async () => {
  await using screen = await render(
    <AgentLendPickerPaneView
      {...paneProps({ lockedProvider: ProviderDriverKind.make("codex") })}
    />,
  );
  await screen.getByRole("button", { name: /Alice/, expanded: false }).click();
  await expect
    .element(screen.getByRole("button", { name: "Request Claude from Alice" }))
    .toBeDisabled();
});

it("disables agents whose CLI is missing on this machine", async () => {
  const props = paneProps({ missingDrivers: ["claudeAgent"] });
  await using screen = await render(<AgentLendPickerPaneView {...props} />);
  await screen.getByRole("button", { name: /Alice/, expanded: false }).click();
  await expect
    .element(screen.getByRole("button", { name: "Request Claude from Alice" }))
    .toBeDisabled();
  await expect
    .element(screen.getByText("Install Claude Code on this computer to borrow it"))
    .toBeVisible();
});

it("sends a machine without Agent-Lend to Settings", async () => {
  const props = paneProps({ installed: false, leases: [], friends: [] });
  await using screen = await render(<AgentLendPickerPaneView {...props} />);
  await screen.getByRole("button", { name: "Set up Agent-Lend in Settings" }).click();
  expect(props.onRequestClose).toHaveBeenCalled();
  await expect.poll(() => screen.router?.state.location.pathname).toBe("/settings/providers");
  await expect
    .element(page.getByText("Manage peers & lending in Settings →"))
    .not.toBeInTheDocument();
});
