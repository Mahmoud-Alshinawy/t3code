import type {
  AgentLendBorrowedLease,
  AgentLendBorrowedLeaseRecord,
  AgentLendOverview,
  AgentLendPeer,
} from "@t3tools/contracts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

/** The OpenCode providers a lender can allow to bill in USD. */
export const AGENT_LEND_OPENCODE_PROVIDERS = [
  "openrouter",
  "anthropic",
  "openai",
  "deepseek",
  "opencode",
] as const;

/** Agents a peer's auto-approve rule can name. */
export const AGENT_LEND_KNOWN_AGENTS = [
  "claude",
  "codex",
  "opencode",
  "opencode-go",
  "agy",
] as const;

/** The failure text of a settled command, or null when it succeeded or was interrupted. */
export function commandFailureMessage<A, E>(
  result: AtomCommandResult<A, E>,
  fallback: string,
): string | null {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return null;
  const error = squashAtomCommandFailure(result);
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  return fallback;
}

export type OptionalNumberInput = number | null | "invalid";

/** Parses a number field: blank means no limit (null). */
export function parseOptionalNumber(
  text: string,
  bounds: { readonly min?: number; readonly max?: number } = {},
): OptionalNumberInput {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value)) return "invalid";
  if (bounds.min !== undefined && value < bounds.min) return "invalid";
  if (bounds.max !== undefined && value > bounds.max) return "invalid";
  return value;
}

export function formatOptionalNumber(value: number | null | undefined): string {
  return value === null || value === undefined ? "" : String(value);
}

/** Splits a comma or newline separated list, dropping blanks and repeats. */
export function splitList(text: string): string[] {
  const seen = new Set<string>();
  for (const part of text.split(/[,\n]/)) {
    const trimmed = part.trim();
    if (trimmed.length > 0) seen.add(trimmed);
  }
  return [...seen];
}

/** `1:05:09`, `4:59` or `0:07` until the deadline; `0:00` once past. */
export function formatCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(remainingMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

export function remainingMsUntil(iso: string | null, nowMs: number): number | null {
  if (iso === null) return null;
  const at = Date.parse(iso);
  return Number.isNaN(at) ? null : at - nowMs;
}

/** True when a lease has not ended and its expiry timestamp (if any) is still in the future. */
export function isActiveUnexpiredLease(
  lease: Pick<AgentLendBorrowedLeaseRecord, "state" | "expiresAt">,
  nowMs: number = Date.now(),
): boolean {
  if (lease.state === "ended") return false;
  const remaining = remainingMsUntil(lease.expiresAt, nowMs);
  return remaining === null || remaining > 0;
}

/** Running borrowed leases first, then live book entries the feed has not reported yet. */
export function mergeBorrowedLeases(
  active: ReadonlyArray<AgentLendBorrowedLease>,
  book: ReadonlyArray<AgentLendBorrowedLeaseRecord>,
  nowMs: number = Date.now(),
): AgentLendBorrowedLeaseRecord[] {
  const seen = new Set(active.map((lease) => lease.leaseId));
  return [
    ...active.filter((lease) => isActiveUnexpiredLease(lease, nowMs)),
    ...book.filter((lease) => !seen.has(lease.leaseId) && isActiveUnexpiredLease(lease, nowMs)),
  ];
}

export type AgentLendListStatus =
  | { readonly kind: "loading" }
  | { readonly kind: "not-installed" }
  | { readonly kind: "not-initialized" }
  | {
      readonly kind: "ready";
      readonly daemonRunning: boolean;
      readonly lending: boolean;
      readonly peers: number;
      readonly lentOut: number;
      readonly borrowed: number;
    };

/** One device merged across its lending and borrowing peer records. */
export interface AgentLendPeerGroup {
  readonly key: string;
  readonly name: string;
  readonly peers: ReadonlyArray<AgentLendPeer>;
  /** Non-revoked records where this device lends to us (we borrow from it). */
  readonly lenderPeers: ReadonlyArray<AgentLendPeer>;
  /** Non-revoked records where this device borrows from us (we lend to it). */
  readonly borrowerPeers: ReadonlyArray<AgentLendPeer>;
  readonly primaryBorrowerPeer: AgentLendPeer | null;
  readonly addresses: ReadonlyArray<string>;
  readonly lastSeenAt: string | null;
  readonly autoApproveEnabled: boolean;
  readonly allRevoked: boolean;
}

const isoMs = (iso: string | null): number => {
  if (!iso) return -1;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? -1 : parsed;
};

/**
 * Groups paired peer records into rows without ever collapsing two distinct
 * unpinned borrowers or two distinct SPKI-pinned devices that happen to share a
 * display name (preventing auto-approve escalation via display-name collisions).
 */
export function groupAgentLendPeers(peers: ReadonlyArray<AgentLendPeer>): AgentLendPeerGroup[] {
  const normalizedPin = (peer: AgentLendPeer) => peer.spkiPin?.trim().toLowerCase() ?? "";
  const normalizedName = (peer: AgentLendPeer) => peer.name.trim().toLocaleLowerCase();

  const pinnedBuckets = new Map<string, AgentLendPeer[]>();
  const unpinned: AgentLendPeer[] = [];
  for (const peer of peers) {
    const pin = normalizedPin(peer);
    if (pin.length > 0) {
      const key = `pin:${pin}`;
      const list = pinnedBuckets.get(key);
      if (list) list.push(peer);
      else pinnedBuckets.set(key, [peer]);
    } else {
      unpinned.push(peer);
    }
  }

  // Index pinned groups by display name so a single unambiguous unpinned borrower
  // can pair with its bidirectional lender record; any name collision stays separate.
  const pinnedKeysByName = new Map<string, string[]>();
  for (const [key, list] of pinnedBuckets) {
    const name = normalizedName(list[0]!);
    if (!name) continue;
    const keys = pinnedKeysByName.get(name) ?? [];
    keys.push(key);
    pinnedKeysByName.set(name, keys);
  }
  const unpinnedBorrowersByName = new Map<string, number>();
  for (const peer of unpinned) {
    if (peer.revoked) continue;
    const name = normalizedName(peer);
    if (!name) continue;
    unpinnedBorrowersByName.set(name, (unpinnedBorrowersByName.get(name) ?? 0) + 1);
  }

  const buckets = new Map<string, AgentLendPeer[]>(pinnedBuckets);
  for (const peer of unpinned) {
    const name = normalizedName(peer);
    const matchingPinned = name ? (pinnedKeysByName.get(name) ?? []) : [];
    const borrowerCount = name ? (unpinnedBorrowersByName.get(name) ?? 0) : 0;
    if (
      !peer.revoked &&
      peer.role === "borrower" &&
      matchingPinned.length === 1 &&
      borrowerCount === 1
    ) {
      buckets.get(matchingPinned[0]!)!.push(peer);
    } else {
      buckets.set(`id:${peer.id}`, [peer]);
    }
  }

  const groups: AgentLendPeerGroup[] = [];
  for (const [key, list] of buckets) {
    const lenderPeers = list.filter((peer) => !peer.revoked && peer.role === "lender");
    const borrowerPeers = list.filter((peer) => !peer.revoked && peer.role === "borrower");
    const addresses: string[] = [];
    const seenAddresses = new Set<string>();
    const addAddress = (addr: string | null) => {
      if (!addr || seenAddresses.has(addr)) return;
      seenAddresses.add(addr);
      addresses.push(addr);
    };
    let lastSeenAt: string | null = null;
    let lastSeenMs = -1;
    for (const peer of list) {
      addAddress(peer.lan);
      addAddress(peer.tailscale);
      addAddress(peer.address);
      const seenMs = isoMs(peer.lastSeenAt);
      if (seenMs > lastSeenMs) {
        lastSeenMs = seenMs;
        lastSeenAt = peer.lastSeenAt;
      }
    }
    const borrowerCandidates =
      borrowerPeers.length > 0
        ? borrowerPeers
        : list.filter((peer) => peer.role === "borrower" || peer.autoApprove !== null);
    const primaryBorrowerPeer =
      [...borrowerCandidates].sort((a, b) => {
        const aAuto = a.autoApprove?.enabled ? 1 : 0;
        const bAuto = b.autoApprove?.enabled ? 1 : 0;
        if (aAuto !== bAuto) return bAuto - aAuto;
        return (
          Math.max(isoMs(b.lastSeenAt), isoMs(b.addedAt)) -
          Math.max(isoMs(a.lastSeenAt), isoMs(a.addedAt))
        );
      })[0] ?? null;
    const displayPeer = list.find((peer) => !peer.revoked) ?? list[0]!;
    groups.push({
      key,
      name: displayPeer.name,
      peers: list,
      lenderPeers,
      borrowerPeers,
      primaryBorrowerPeer,
      addresses,
      lastSeenAt,
      autoApproveEnabled: borrowerPeers.some((peer) => peer.autoApprove?.enabled === true),
      allRevoked: list.every((peer) => peer.revoked),
    });
  }
  return groups;
}

/** What the provider list row says about agent-lend in one line. */
export function agentLendListStatus(
  overview: AgentLendOverview | null,
  borrowedCount: number,
): AgentLendListStatus {
  if (overview === null) return { kind: "loading" };
  if (!overview.installed) return { kind: "not-installed" };
  if (overview.lenderConfig === null && overview.borrowerConfig === null) {
    return { kind: "not-initialized" };
  }
  return {
    kind: "ready",
    daemonRunning: overview.daemon?.running === true,
    lending: overview.lenderConfig?.enabled === true,
    peers: groupAgentLendPeers(overview.peers).filter((group) => !group.allRevoked).length,
    lentOut: overview.activeLeases.filter((lease) => isActiveUnexpiredLease(lease)).length,
    borrowed: borrowedCount,
  };
}

/** Share of a cap used, clamped to 0..1, or null when either side is unknown. */
export function usageFraction(used: number | null, cap: number | null): number | null {
  if (used === null || cap === null || cap <= 0) return null;
  return Math.min(1, Math.max(0, used / cap));
}
