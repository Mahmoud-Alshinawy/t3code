import {
  type AgentLendBorrowedLease,
  agentLendInstanceIdForLease,
} from "@t3tools/contracts/agentLend";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RegistryContext } from "@effect/atom-react";
import type { AgentLendState } from "@t3tools/client-runtime/state/agent-lend";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { agentLendEnvironment } from "../../state/agentLend";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { makeAgent, makeCatalog, makeLease, makePeer } from "./agentLendPicker.fixtures";

const localId = ProviderInstanceId.make("codex");
const leaseId = agentLendInstanceIdForLease("lease-1");

const snapshot = (instanceId: ProviderInstanceId) => ({
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready" as const,
  auth: { status: "authenticated" as const },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
});

function Picker(props: { enableAgentLend?: boolean; activeInstanceId?: ProviderInstanceId }) {
  return (
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={props.activeInstanceId ?? localId}
      model="local-model"
      lockedProvider={null}
      instanceEntries={deriveProviderInstanceEntries([snapshot(localId), snapshot(leaseId)])}
      keybindings={[]}
      modelOptionsByInstance={
        new Map([
          [localId, [{ slug: "local-model", name: "Local model" }]],
          [leaseId, [{ slug: "borrowed-model", name: "Borrowed model" }]],
        ])
      }
      triggerAriaLabel="Choose model"
      onInstanceModelChange={() => {}}
      {...(props.enableAgentLend ? { enableAgentLend: true } : {})}
    />
  );
}

const railItem = (id: string) =>
  document.querySelector(`[data-model-picker-sidebar] [data-model-picker-provider="${id}"]`);

it("keeps leases and the Agent-Lend tab out of pickers that did not enable it", async () => {
  await using _ = await render(<Picker />);
  await page.getByRole("button", { name: "Choose model" }).click();
  await expect.element(page.getByPlaceholder("Search models...")).toBeVisible();
  expect(railItem(localId)).not.toBeNull();
  expect(railItem("agentLend")).toBeNull();
  expect(railItem(leaseId)).toBeNull();

  await page.getByPlaceholder("Search models...").fill("model");
  await expect.element(page.getByRole("option", { name: /Local model/ })).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: /Borrowed model/ }))
    .not.toBeInTheDocument();
});

it("adds the Agent-Lend tab under the providers in the composer's picker", async () => {
  await using _ = await render(<Picker enableAgentLend />);
  await page.getByRole("button", { name: "Choose model" }).click();
  await expect
    .element(page.getByRole("button", { name: "Agent-Lend, lease active" }))
    .toBeVisible();
  expect(railItem(leaseId)).toBeNull();
  const items = [...document.querySelectorAll<HTMLElement>("[data-model-picker-provider]")].map(
    (item) => item.dataset.modelPickerProvider,
  );
  expect(items).toEqual(["favorites", localId, "agentLend"]);

  await page.getByRole("button", { name: "Agent-Lend, lease active" }).click();
  await expect
    .element(page.getByRole("button", { name: "Set up Agent-Lend in Settings" }))
    .toBeVisible();
});

it("opens on the Agent-Lend tab while the thread runs on a lease", async () => {
  await using _ = await render(<Picker enableAgentLend activeInstanceId={leaseId} />);
  expect(document.querySelector("[data-chat-provider-model-picker-agent-lend]")).not.toBeNull();
  await page.getByRole("button", { name: "Choose model" }).click();
  await expect
    .element(page.getByRole("button", { name: "Agent-Lend, lease active" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(page.getByRole("searchbox", { name: "Search Agent-Lend" })).toBeVisible();
});

/** A registry whose Agent-Lend feed holds one friend sharing usage and one hiding it. */
function seededRegistry(
  environmentId: EnvironmentId,
  activeLeases: ReadonlyArray<AgentLendBorrowedLease> = [],
) {
  const aliceCatalog = makeCatalog({
    agents: [
      makeAgent(),
      makeAgent({
        agent: "codex",
        usage: {
          fiveHourPct: 42,
          fiveHourResetsAt: "2026-01-01T04:00:00.000Z",
          weeklyPct: 19,
          weeklyResetsAt: null,
          reservePct: 5,
          observedAt: null,
        },
      }),
      makeAgent({
        agent: "opencode",
        quotaKind: "usd_tokens_turns",
        proxyProviders: ["openrouter"],
        usage: null,
      }),
    ],
  });
  const hiddenPeer = makePeer({ id: "peer-hidden", name: "DESKTOP-HIDDEN" });
  const hiddenCatalog = makeCatalog({
    peer: hiddenPeer,
    agents: [makeAgent({ agent: "codex", usage: null })],
  });
  const catalogs = [aliceCatalog, hiddenCatalog];
  const feed: AgentLendState = {
    overview: {
      installed: true,
      version: null,
      binaryPath: null,
      daemon: null,
      lenderConfig: null,
      borrowerConfig: null,
      peers: [aliceCatalog.peer, hiddenPeer],
      activeLeases: [],
      borrowedLeaseBook: [],
      missingDrivers: [],
      pendingApprovals: [],
      doctor: [],
    },
    peerCatalogs: catalogs,
    activeLeases: [...activeLeases],
    pendingApprovals: [],
  };
  const stateAtom = agentLendEnvironment.state(environmentId);
  const probeAtom = agentLendEnvironment.probePeers({ environmentId, input: {} });
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(stateAtom, AsyncResult.success(feed)),
      Atom.initialValue(probeAtom, AsyncResult.success({ peerCatalogs: catalogs })),
    ],
  });
  registry.mount(stateAtom);
  registry.mount(probeAtom);
  return registry;
}

it("closes the picker menu when opening the lease request dialog", async () => {
  const environmentId = EnvironmentId.make("env-1");
  await using _ = await render(
    <RegistryContext value={seededRegistry(environmentId)}>
      <ProviderModelPicker
        environmentId={environmentId}
        activeInstanceId={localId}
        model="local-model"
        lockedProvider={null}
        instanceEntries={deriveProviderInstanceEntries([snapshot(localId)])}
        keybindings={[]}
        modelOptionsByInstance={new Map([[localId, [{ slug: "local-model", name: "Local" }]]])}
        triggerAriaLabel="Choose model"
        enableAgentLend
        initialTab="agentLend"
        onInstanceModelChange={() => {}}
      />
    </RegistryContext>,
  );
  await page.getByRole("button", { name: "Choose model" }).click();
  await page.getByRole("button", { name: /Alice/, expanded: false }).click();
  await page.getByRole("button", { name: "Request Claude from Alice" }).click();

  // The top picker closes so the borrow dialog sits cleanly on screen.
  await expect.poll(() => document.querySelector("[data-agent-lend-picker-pane]")).toBeNull();
  const fiveHourGroup = page.getByRole("group", { name: "5-hour cap" });
  await fiveHourGroup.getByRole("button", { name: "10%" }).click();
  await expect
    .element(fiveHourGroup.getByRole("button", { name: "10%" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(page.getByText("Up to 66% of 5h available")).toBeVisible();
});

it("leaves the right panel empty by default in Agent-Lend and shows per-agent usage or hidden notice on device click", async () => {
  await page.viewport(1100, 900);
  const environmentId = EnvironmentId.make("env-1");
  await using _ = await render(
    <RegistryContext value={seededRegistry(environmentId)}>
      <div style={{ paddingTop: 460, paddingLeft: 48 }}>
        <ProviderModelPicker
          environmentId={environmentId}
          activeInstanceId={localId}
          model="local-model"
          lockedProvider={null}
          instanceEntries={deriveProviderInstanceEntries([snapshot(localId)])}
          keybindings={[]}
          modelOptionsByInstance={new Map([[localId, [{ slug: "local-model", name: "Local" }]]])}
          triggerAriaLabel="Choose model"
          effortColumn={<div>Reasoning options</div>}
          enableAgentLend
          initialTab="agentLend"
          onInstanceModelChange={() => {}}
        />
      </div>
    </RegistryContext>,
  );
  await page.getByRole("button", { name: "Choose model" }).click();

  // Right column is empty by default (no model reasoning column leaking through).
  await expect.element(page.getByText("Reasoning options")).not.toBeInTheDocument();
  expect(document.querySelector('[data-agent-lend-peer-usage-panel="empty"]')).not.toBeNull();

  // Clicking a device sharing usage lists each of its agents and their usage percentages.
  await page.getByRole("button", { name: /Alice/, expanded: false }).click();
  expect(document.querySelector('[data-agent-lend-peer-usage-panel="populated"]')).not.toBeNull();
  const panel = document.querySelector('[data-agent-lend-peer-usage-panel="populated"]')!;
  expect(panel.textContent).toContain("Claude");
  expect(panel.textContent).toContain("14%");
  expect(panel.textContent).toContain("Codex");
  expect(panel.textContent).toContain("42%");
  expect(panel.textContent).not.toContain("OpenCode (openrouter)");
  expect(panel.textContent?.match(/Keeps 20% of 5h in reserve/g)).toHaveLength(1);

  // Collapsing the selected device clears the right panel back to empty.
  await page.getByRole("button", { name: /Alice/, expanded: true }).click();
  expect(document.querySelector('[data-agent-lend-peer-usage-panel="empty"]')).not.toBeNull();

  // Clicking a device whose lender hides usage shows the hidden notice.
  await page.getByRole("button", { name: /DESKTOP-HIDDEN/, expanded: false }).click();
  await expect.element(page.getByText("Usage hidden by the lender.")).toBeVisible();
});

it("lets a borrowed lease switch models and shows its reasoning column until a friend is inspected", async () => {
  await page.viewport(1100, 900);
  const environmentId = EnvironmentId.make("env-1");
  const activeLease = makeLease({ leaseId: "lease-1", model: null });
  const registry = seededRegistry(environmentId, [activeLease]);
  const onInstanceModelChange = vi.fn();
  await using _ = await render(
    <RegistryContext value={registry}>
      <div style={{ paddingTop: 460, paddingLeft: 48 }}>
        <ProviderModelPicker
          environmentId={environmentId}
          activeInstanceId={leaseId}
          model="gpt-6.3-astra"
          lockedProvider={null}
          instanceEntries={deriveProviderInstanceEntries([snapshot(localId), snapshot(leaseId)])}
          keybindings={[]}
          modelOptionsByInstance={
            new Map([
              [localId, [{ slug: "local-model", name: "Local" }]],
              [
                leaseId,
                [
                  { slug: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
                  { slug: "gpt-5.3-codex", name: "GPT-5.3 Codex" },
                ],
              ],
            ])
          }
          triggerAriaLabel="Choose model"
          effortColumn={<div>Borrowed reasoning options</div>}
          enableAgentLend
          initialTab="agentLend"
          onInstanceModelChange={onInstanceModelChange}
        />
      </div>
    </RegistryContext>,
  );
  await page.getByRole("button", { name: "Choose model" }).click();

  // On an active lease, the right panel shows the borrowed model's reasoning column and models list.
  await expect.element(page.getByText("Borrowed reasoning options")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "GPT-5.3 Codex" })).toBeVisible();
  await page.getByRole("button", { name: "GPT-5.3 Codex" }).click();
  expect(onInstanceModelChange).toHaveBeenCalledWith(leaseId, "gpt-5.3-codex");

  // Clicking a friend replaces the right column with that friend's usage panel.
  await page.getByRole("button", { name: /Alice/, expanded: false }).click();
  await expect.element(page.getByText("Borrowed reasoning options")).not.toBeInTheDocument();
  expect(document.querySelector('[data-agent-lend-peer-usage-panel="populated"]')).not.toBeNull();
});
