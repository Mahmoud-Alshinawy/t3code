import "~/index.css";

import type { AgentLendState } from "@t3tools/client-runtime/state/agent-lend";
import type { AgentLendBorrowedLease, AgentLendOverview } from "@t3tools/contracts/agentLend";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  hasAgentLendLenderPeer,
  useAgentLendLeaseBannerItemFromFeed,
} from "./AgentLendLeaseBanner";

const NOW_MS = Date.parse("2026-12-17T12:00:00.000Z");
const at = (offsetMs: number) => new Date(NOW_MS + offsetMs).toISOString();
const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("agentlend_lease-1");

/** Freezes `Date` for one test; timers keep running. */
function frozenClock(): Disposable {
  vi.setSystemTime(NOW_MS);
  return { [Symbol.dispose]: () => vi.useRealTimers() };
}

function lease(overrides: Partial<AgentLendBorrowedLease> = {}): AgentLendBorrowedLease {
  return {
    leaseId: "lease-1",
    peerId: "peer-1",
    peerName: "Alice",
    agent: "claude",
    provider: null,
    model: null,
    allowedModels: [],
    state: "active",
    pauseReason: null,
    resetsAt: null,
    expiresAt: at(102 * 60_000),
    usedFiveHourPct: 14,
    fiveHourCapPct: 25,
    usedWeeklyPct: null,
    weeklyCapPct: null,
    usedUsd: null,
    maxUsd: null,
    usedTokens: null,
    maxTokens: null,
    fiveHourKnown: true,
    weeklyKnown: false,
    instanceId,
    driver,
    ...overrides,
  };
}

function overview(overrides: Partial<AgentLendOverview> = {}): AgentLendOverview {
  return {
    installed: true,
    version: null,
    binaryPath: null,
    daemon: null,
    lenderConfig: null,
    borrowerConfig: null,
    peers: [],
    activeLeases: [],
    borrowedLeaseBook: [],
    missingDrivers: [],
    pendingApprovals: [],
    doctor: [],
    ...overrides,
  };
}

function feedState(
  leases: ReadonlyArray<AgentLendBorrowedLease>,
  book = overview(),
): AgentLendState {
  return { overview: book, peerCatalogs: [], activeLeases: leases, pendingApprovals: [] };
}

function Harness(props: {
  readonly selectedInstanceId: ProviderInstanceId | null;
  readonly state: AgentLendState | null;
  readonly onSwitchToOwnProvider: (driver: ProviderDriverKind | null) => void;
  readonly onOpenBorrowPicker: () => void;
}) {
  const item = useAgentLendLeaseBannerItemFromFeed(
    props.selectedInstanceId,
    { state: props.state, loaded: props.state !== null },
    props,
  );
  if (item === null) return <div data-testid="no-banner" />;
  return (
    <div data-testid="banner" data-variant={item.variant}>
      <span data-testid="title">{item.title}</span>
      <span data-testid="description">{item.description}</span>
      {item.actions}
    </div>
  );
}

async function renderBanner(
  state: AgentLendState | null,
  options: {
    readonly selectedInstanceId?: ProviderInstanceId;
  } = {},
) {
  const onSwitchToOwnProvider = vi.fn();
  const onOpenBorrowPicker = vi.fn();
  const screen = await render(
    <Harness
      selectedInstanceId={options.selectedInstanceId ?? instanceId}
      state={state}
      onSwitchToOwnProvider={onSwitchToOwnProvider}
      onOpenBorrowPicker={onOpenBorrowPicker}
    />,
  );
  return { screen, onSwitchToOwnProvider, onOpenBorrowPicker };
}

async function expectDescription(pattern: RegExp) {
  await vi.waitFor(() =>
    expect(document.querySelector("[data-testid=description]")?.textContent ?? "").toMatch(pattern),
  );
}

describe("useAgentLendLeaseBannerItem", () => {
  it("shows nothing for a thread on its own provider", async () => {
    const { screen } = await renderBanner(feedState([lease()]), {
      selectedInstanceId: ProviderInstanceId.make("claudeAgent"),
    });
    await using _screen = screen;
    await expect.element(page.getByTestId("no-banner")).toBeInTheDocument();
  });

  it("waits for the first snapshot before saying a lease ended", async () => {
    const { screen } = await renderBanner(null);
    await using _screen = screen;
    await expect.element(page.getByTestId("no-banner")).toBeInTheDocument();
  });

  it("shows an active lease's progress without inline switch or release buttons", async () => {
    using _clock = frozenClock();
    const { screen } = await renderBanner(feedState([lease()]));
    await using _screen = screen;
    await expect.element(page.getByTestId("banner")).toHaveAttribute("data-variant", "info");
    await expect
      .element(page.getByTestId("title"))
      .toHaveTextContent("Borrowing Claude from Alice");
    await expectDescription(/^14% \/ 25% 5h · 1h 42m left$/);
    await expect.element(page.getByRole("button", { name: "Switch back" })).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Release" })).not.toBeInTheDocument();
  });

  it("warns when the lease ends within ten minutes", async () => {
    using _clock = frozenClock();
    const { screen } = await renderBanner(
      feedState([
        lease({ expiresAt: at(5 * 60_000), fiveHourCapPct: null, usedUsd: 0.32, maxUsd: 1 }),
      ]),
    );
    await using _screen = screen;
    await expect.element(page.getByTestId("banner")).toHaveAttribute("data-variant", "warning");
    await expectDescription(/^\$0\.32 \/ \$1\.00 · 5m left$/);
  });

  it("shows why a paused lease stopped", async () => {
    using _clock = frozenClock();
    const { screen } = await renderBanner(
      feedState([
        lease({
          state: "paused",
          pauseReason: "Lender's reserve reached",
          resetsAt: at(30 * 60_000),
        }),
      ]),
    );
    await using _screen = screen;
    await expect.element(page.getByTestId("banner")).toHaveAttribute("data-variant", "warning");
    await expect.element(page.getByTestId("title")).toHaveTextContent("Paused · Alice's Claude");
    await expectDescription(/^Lender's reserve reached · resets in 30m$/);
  });

  it("offers recovery when the thread's lease is gone", async () => {
    const { screen, onSwitchToOwnProvider, onOpenBorrowPicker } = await renderBanner(
      feedState([], overview({ borrowedLeaseBook: [lease({ state: "ended" })] })),
    );
    await using _screen = screen;
    await expect.element(page.getByTestId("banner")).toHaveAttribute("data-variant", "warning");
    await expect.element(page.getByTestId("title")).toHaveTextContent("Borrowed session ended");
    await page.getByRole("button", { name: "Switch to my provider" }).click();
    expect(onSwitchToOwnProvider).toHaveBeenCalledWith(driver);
    await page.getByRole("button", { name: "Borrow again" }).click();
    expect(onOpenBorrowPicker).toHaveBeenCalledOnce();
  });

  it("falls back to the default provider when the ended lease is unknown", async () => {
    const { screen, onSwitchToOwnProvider } = await renderBanner(feedState([]));
    await using _screen = screen;
    await page.getByRole("button", { name: "Switch to my provider" }).click();
    expect(onSwitchToOwnProvider).toHaveBeenCalledWith(null);
  });
});

describe("hasAgentLendLenderPeer", () => {
  const peer = {
    id: "peer-1",
    name: "Alice",
    role: "lender" as const,
    address: null,
    lan: null,
    tailscale: null,
    spkiPin: null,
    trusted: true,
    revoked: false,
    autoApprove: null,
    addedAt: null,
    lastSeenAt: null,
  };
  const withPeer = (overrides: Partial<AgentLendOverview["peers"][number]>) =>
    feedState([], overview({ peers: [{ ...peer, ...overrides }] }));

  it("counts paired peers that can lend, not borrowers or revoked peers", () => {
    expect(hasAgentLendLenderPeer(null)).toBe(false);
    expect(hasAgentLendLenderPeer(withPeer({}))).toBe(true);
    expect(hasAgentLendLenderPeer(withPeer({ role: null }))).toBe(true);
    expect(hasAgentLendLenderPeer(withPeer({ role: "borrower" }))).toBe(false);
    expect(hasAgentLendLenderPeer(withPeer({ revoked: true }))).toBe(false);
  });
});
