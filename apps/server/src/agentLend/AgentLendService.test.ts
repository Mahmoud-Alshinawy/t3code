import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  type AgentLendStreamEvent,
  agentLendInstanceIdForLease,
} from "@t3tools/contracts/agentLend";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as AgentLendEphemeralInstances from "./AgentLendEphemeralInstances.ts";
import * as AgentLendService from "./AgentLendService.ts";

interface Spawned {
  readonly command: string;
  readonly shell: boolean;
  readonly args: ReadonlyArray<string>;
  readonly stdin: Array<string>;
  /** Lines the fake process prints; shutting it down ends the process. */
  readonly stdout: Queue.Queue<string>;
  killed: boolean;
}

type Reply = (args: ReadonlyArray<string>) => string | "stream";

/** A spawner whose `agent-lend` answers from `reply`; `"stream"` keeps it running on a queue. */
const makeFakeSpawner = (reply: Reply, brokenPipe = false) =>
  Effect.gen(function* () {
    const spawned = yield* Queue.unbounded<Spawned>();
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const { args, ...spec } = command as unknown as {
          readonly command: string;
          readonly args: ReadonlyArray<string>;
          readonly options: { readonly shell?: boolean };
        };
        // Windows runs the launcher script through node, so skip to agent-lend's own arguments.
        const answer = reply(args[0]?.endsWith(".js") ? args.slice(1) : args);
        const stdout = yield* Queue.unbounded<string>();
        const exited = yield* Deferred.make<void>();
        const process: Spawned = {
          command: spec.command,
          shell: spec.options.shell === true,
          args,
          stdin: [],
          stdout,
          killed: false,
        };
        const kill = Effect.sync(() => {
          process.killed = true;
        }).pipe(Effect.andThen(Deferred.succeed(exited, undefined)));
        yield* Effect.addFinalizer(() => kill);
        yield* Queue.offer(spawned, process);
        const lines =
          answer === "stream"
            ? Stream.fromQueue(stdout).pipe(Stream.interruptWhen(Deferred.await(exited)))
            : Stream.make(answer);
        const exitCode = ChildProcessSpawner.ExitCode(0);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode:
            answer === "stream"
              ? Deferred.await(exited).pipe(Effect.as(exitCode))
              : Effect.succeed(exitCode),
          exitStatus: Effect.succeed({ _tag: "Exited", code: exitCode }),
          isRunning: Effect.succeed(true),
          kill: () => kill.pipe(Effect.asVoid),
          unref: Effect.succeed(Effect.void),
          stdin: brokenPipe
            ? Sink.fail(
                PlatformError.systemError({ _tag: "Unknown", module: "Stream", method: "write" }),
              )
            : Sink.forEach((chunk: Uint8Array) =>
                Effect.gen(function* () {
                  const line = new TextDecoder().decode(chunk);
                  process.stdin.push(line);
                  if (line === '{"cmd":"release"}\n')
                    yield* Queue.offer(
                      stdout,
                      JSON.stringify({ type: "ended", reason: "released by borrower" }),
                    );
                }),
              ),
          stdout: Stream.encodeText(lines.pipe(Stream.map((line) => `${line}\n`))),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
    return { spawner, spawned };
  });

/** A registry that runs whatever ephemeral instance is published. */
const fakeRegistry = Layer.effect(
  ProviderInstanceRegistry.ProviderInstanceRegistry,
  Effect.gen(function* () {
    const ephemeral = yield* AgentLendEphemeralInstances.AgentLendEphemeralInstances;
    const changes = yield* PubSub.unbounded<void>();
    yield* ephemeral.changes.pipe(
      Stream.runForEach(() => PubSub.publish(changes, undefined)),
      Effect.forkScoped,
    );
    return ProviderInstanceRegistry.ProviderInstanceRegistry.of({
      getInstance: (instanceId) =>
        ephemeral.get.pipe(
          Effect.map((map) =>
            instanceId in map
              ? ({
                  instanceId,
                  snapshot: {
                    getSnapshot: Effect.succeed({ models: [{ slug: "default-model" }] }),
                  },
                } as unknown as ProviderInstance)
              : undefined,
          ),
        ),
      listInstances: Effect.succeed([]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.fromPubSub(changes),
      subscribeChanges: PubSub.subscribe(changes),
    });
  }),
);

const setup = (
  reply: Reply,
  options: {
    readonly installed?: boolean;
    readonly clis?: ReadonlyArray<string>;
    readonly platform?: NodeJS.Platform;
    /** Every process has closed its stdin, like one that exits without reading it. */
    readonly brokenPipe?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agent-lend-bin-" });
    const clis = options.clis ?? ["claude", "codex", "opencode"];
    for (const cli of options.installed !== false ? ["agent-lend", ...clis] : clis) {
      const binary = path.join(binDir, options.platform === "win32" ? `${cli}.cmd` : cli);
      yield* fileSystem.writeFileString(binary, "#!/bin/sh\n");
      yield* fileSystem.chmod(binary, 0o755);
    }
    const { spawner, spawned } = yield* makeFakeSpawner(reply, options.brokenPipe);
    const context = yield* Layer.build(
      AgentLendService.layer.pipe(
        Layer.provideMerge(fakeRegistry),
        Layer.provideMerge(AgentLendEphemeralInstances.layer),
        Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        Layer.provide(Layer.succeed(HostProcess.Environment, { PATH: binDir, PATHEXT: ".cmd" })),
        Layer.provide(Layer.succeed(HostProcess.Platform, options.platform ?? "linux")),
        // Keep the real ~/.local/bin out of the binary lookup.
        Layer.provide(Layer.succeed(HostProcess.HomeDirectory, binDir)),
        Layer.provide(SecureRandom.layerWebCrypto),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-lend-" })),
      ),
    );
    return {
      service: Context.get(context, AgentLendService.AgentLendService),
      ephemeral: Context.get(context, AgentLendEphemeralInstances.AgentLendEphemeralInstances),
      spawned,
      binDir,
      stateDir: Context.get(context, ServerConfig.ServerConfig).stateDir,
    };
  });

const nextSpawned = (spawned: Queue.Queue<Spawned>, command: string) =>
  Queue.take(spawned).pipe(
    Effect.repeat({ until: (process) => process.args.join(" ").startsWith(command) }),
  );

const overviewReply = JSON.stringify({
  version: "1.4.0",
  daemon: { running: true },
  peers: [
    {
      id: "p1",
      name: "Desk",
      role: "borrower",
      endpoints: { lan: "desk:7433" },
      auto_approve: { enabled: true },
    },
  ],
  lender_config: {
    reserve_pct: 15,
    share_usage_summary: false,
    approval_timeout: "1m30s",
    max_lease_duration: "2h30m0s",
    allowed_opencode_providers: ["test"],
  },
  borrowed_leases: [{ lease_id: "old/1", peer_id: "p1", peer_name: "Desk", agent: "claude" }],
});

const reply: Reply = (args) => {
  const command = args.join(" ");
  if (command.startsWith("api overview")) return overviewReply;
  if (command.startsWith("api proxy-serve") || command === "api approvals watch") return "stream";
  if (command.startsWith("api peer trust")) {
    return JSON.stringify({ error: "start it first" });
  }
  return JSON.stringify({ ok: true });
};

const pendingApprovalLine = JSON.stringify({
  type: "pending",
  approval: { id: "a1", peer_id: "p1", peer_name: "Desk", agent: "codex" },
});

describe("AgentLendService", () => {
  it.effect("reports agent-lend as not installed without spawning anything", () =>
    Effect.gen(function* () {
      const { service, spawned } = yield* setup(reply, { installed: false });
      const overview = yield* service.getOverview;
      expect(overview).toMatchObject({ installed: false, binaryPath: null, peers: [] });
      expect(yield* Queue.size(spawned)).toBe(0);
      const error = yield* Effect.flip(service.createInvite);
      expect(error).toMatchObject({ _tag: "AgentLendError", reason: "not_installed" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses to borrow an agent whose CLI is missing before asking the friend", () =>
    Effect.gen(function* () {
      const { service, spawned } = yield* setup(reply, { clis: ["claude"] });
      expect((yield* service.getOverview).missingDrivers).toEqual(["codex", "opencode"]);
      yield* Queue.take(spawned);
      const error = yield* Effect.flip(service.requestLease({ peerId: "p1", agent: "codex" }));
      expect(error).toMatchObject({ reason: "unsupported" });
      expect(error.message).toContain("Install codex here first");
      expect(yield* Queue.size(spawned)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("says why a pairing only works one way and finishes it", () =>
    Effect.gen(function* () {
      const { service, spawned } = yield* setup((args) => {
        const command = args.join(" ");
        const peer = { id: "p1", name: "Desk", role: "lender" };
        if (command.startsWith("api join")) {
          return JSON.stringify({
            peer,
            mutual: false,
            mutual_code: "friend_outdated",
            mutual_error: "old",
          });
        }
        if (command.startsWith("api peer pair-back")) {
          return JSON.stringify({ peer, mutual: true });
        }
        return reply(args);
      });
      expect(yield* service.joinPeer({ invite: "alend1:x" })).toMatchObject({
        id: "p1",
        pairing: { mutual: false, reason: "friend_outdated", detail: "old" },
      });
      expect(yield* service.pairBack({ peerId: "p1" })).toMatchObject({ mutual: true });
      const process = yield* nextSpawned(spawned, "api peer pair-back");
      expect(process.args).toEqual(["api", "peer", "pair-back", "--peer", "p1"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reads the overview through `api overview` and names each lease's instance", () =>
    Effect.gen(function* () {
      const { service, spawned } = yield* setup(reply);
      const overview = yield* service.getOverview;
      expect(overview).toMatchObject({
        installed: true,
        version: "1.4.0",
        daemon: { running: true },
      });
      expect(overview.lenderConfig).toMatchObject({
        reservePct: 15,
        shareUsageSummary: false,
        approvalTimeoutSeconds: 90,
        maxLeaseHours: 2.5,
        allowedOpenCodeProviders: ["test"],
      });
      expect(overview.peers[0]).toMatchObject({ id: "p1", trusted: true });
      expect(overview.borrowedLeaseBook[0]).toMatchObject({
        leaseId: "old/1",
        instanceId: agentLendInstanceIdForLease("old/1"),
        driver: "claudeAgent",
      });
      const process = yield* Queue.take(spawned);
      expect(process.args).toEqual(["api", "overview"]);
      expect(process.stdin.join("")).toBe("");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps invites off argv and translates the CLI catalog and config", () =>
    Effect.gen(function* () {
      const { service, spawned } = yield* setup((args) => {
        switch (args[1]) {
          case "invite":
            return JSON.stringify({
              invite_token: "alend1:secret",
              command: "agent-lend join alend1:secret",
              pair: { expires_at: "later" },
            });
          case "join":
            return JSON.stringify({
              peer: {
                id: "p1",
                name: "Desk",
                role: "lender",
                endpoints: { tailscale: "host:123" },
              },
            });
          case "peers":
            return JSON.stringify({
              peers: [
                {
                  peer_id: "p1",
                  name: "Desk",
                  online: true,
                  latency_ms: 5,
                  agents: [
                    {
                      name: "agy",
                      available: true,
                      modes: ["proxy"],
                      quota_kind: "subscription",
                      models: [{ id: "gemini" }],
                      usage: {
                        five_hour_pct: 13,
                        weekly_pct: 2,
                        reserve_pct: 20,
                        observed_at: "now",
                      },
                    },
                  ],
                },
              ],
            });
          default:
            return reply(args);
        }
      });
      const invite = yield* service.createInvite;
      expect(invite).toEqual({ invite: "alend1:secret", expiresAt: "later" });
      expect(yield* service.joinPeer({ invite: invite.invite, name: "Desk" })).toMatchObject({
        tailscale: "host:123",
      });
      const join = yield* nextSpawned(spawned, "api join");
      expect(join.args).toEqual(["api", "join", "--invite", "-", "--alias", "Desk"]);
      expect(join.stdin.join("")).toBe(invite.invite);
      expect(yield* service.probePeers({ peerIds: ["p1"] })).toMatchObject({
        peerCatalogs: [
          {
            latencyMs: 5,
            agents: [
              {
                agent: "agy",
                proxyCapable: true,
                quotaKind: "subscription",
                usage: { fiveHourPct: 13, reservePct: 20, observedAt: "now" },
              },
            ],
          },
        ],
      });
      expect((yield* nextSpawned(spawned, "api peers")).args.slice(-2)).toEqual(["--peer", "p1"]);
      yield* service.updateConfig({
        lender: {
          defaultMaxHours: 1.5,
          shareUsageSummary: false,
          allowedOpenCodeProviders: ["google"],
        },
        borrower: { name: "Desk" },
      });
      const config = yield* nextSpawned(spawned, "api config set --json");
      expect(JSON.parse(config.args[4] ?? "")).toEqual({
        lender: {
          default_lease_duration: "5400s",
          share_usage_summary: false,
          allowed_opencode_providers: ["google"],
        },
        borrower: { display_name: "Desk" },
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reads usage again until a friend's numbers arrive, while someone is subscribed", () =>
    Effect.gen(function* () {
      const probes: Array<string> = [];
      let ready = false;
      const { service } = yield* setup((args) => {
        const command = args.join(" ");
        if (!command.startsWith("api peers probe")) return reply(args);
        probes.push(command);
        const usage = ready ? { reserve_pct: 25, five_hour_pct: 7 } : { reserve_pct: 25 };
        return JSON.stringify({
          peers: [
            {
              peer_id: "p1",
              name: "Desk",
              online: true,
              agents: [{ name: "opencode-go", available: true, modes: ["proxy"], usage }],
            },
          ],
        });
      });
      const events = yield* Queue.unbounded<AgentLendStreamEvent>();
      const nextCatalogs = Queue.take(events).pipe(
        Effect.repeat({ until: (event) => event._tag === "peersUpdated" }),
      );
      const subscription = yield* service.subscribe({ showsApprovals: false }).pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      yield* Queue.take(events);

      yield* service.probePeers({});
      // Asking again while numbers are awaited must not start a second round of retries.
      yield* service.probePeers({});
      yield* nextCatalogs;
      yield* nextCatalogs;
      for (const [seconds, count] of [
        [6, 3],
        [8, 4],
        [10, 5],
        [14, 6],
        [18, 7],
      ] as const) {
        yield* TestClock.adjust(`${seconds} seconds`);
        yield* nextCatalogs;
        expect(probes.length).toBe(count);
      }
      expect(probes.at(-1)).toBe("api peers probe --peer p1");
      ready = true;
      yield* TestClock.adjust("20 seconds");
      expect(yield* nextCatalogs).toMatchObject({
        peerCatalogs: [{ agents: [{ usage: { fiveHourPct: 7 } }] }],
      });

      // Numbers that arrive end the retries early.
      ready = false;
      yield* service.probePeers({});
      ready = true;
      yield* TestClock.adjust("6 seconds");
      yield* nextCatalogs;
      yield* nextCatalogs;
      expect(probes.length).toBe(10);
      yield* TestClock.adjust("2 minutes");
      expect(probes.length).toBe(10);

      ready = false;
      yield* service.probePeers({});
      yield* Fiber.interrupt(subscription);
      yield* TestClock.adjust("2 minutes");
      expect(probes.length).toBe(11);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps friends in order when one friend's usage arrives late", () =>
    Effect.gen(function* () {
      const peer = (id: string, usage: object) => ({
        peer_id: id,
        name: id,
        online: true,
        agents: [{ name: "claude", available: true, modes: ["proxy"], usage }],
      });
      const read = { reserve_pct: 25, five_hour_pct: 7 };
      const { service } = yield* setup((args) => {
        const command = args.join(" ");
        if (!command.startsWith("api peers probe")) return reply(args);
        return JSON.stringify({
          peers: command.includes("--peer")
            ? [peer("p1", read)]
            : [peer("p1", { reserve_pct: 25 }), peer("p2", read)],
        });
      });
      const events = yield* Queue.unbounded<AgentLendStreamEvent>();
      yield* service.subscribe({ showsApprovals: false }).pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const nextOrder = Queue.take(events).pipe(
        Effect.repeat({ until: (event) => event._tag === "peersUpdated" }),
        Effect.map((event) =>
          event._tag === "peersUpdated" ? event.peerCatalogs.map((c) => c.peer.id) : [],
        ),
      );
      yield* Queue.take(events);
      yield* service.probePeers({});
      expect(yield* nextOrder).toEqual(["p1", "p2"]);
      yield* TestClock.adjust("6 seconds");
      expect(yield* nextOrder).toEqual(["p1", "p2"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("takes over approvals only while a subscriber shows them", () =>
    Effect.gen(function* () {
      let peers = 1;
      const { service, spawned } = yield* setup((args) => {
        if (!args.join(" ").startsWith("api overview")) return reply(args);
        const overview = JSON.parse(overviewReply);
        return JSON.stringify({ ...overview, peers: overview.peers.slice(0, peers) });
      });
      const viewerEvents = yield* Queue.unbounded<AgentLendStreamEvent>();
      yield* service.subscribe({ showsApprovals: false }).pipe(
        Stream.runForEach((event) => Queue.offer(viewerEvents, event)),
        Effect.forkScoped,
      );
      const nextSnapshot = Queue.take(viewerEvents).pipe(
        Effect.repeat({ until: (event) => event._tag === "snapshot" }),
      );
      yield* nextSnapshot;
      expect((yield* Queue.take(spawned)).args[1]).toBe("overview");
      expect(yield* Queue.size(spawned)).toBe(0);

      // Without the watch, a changed peer list is noticed by looking.
      peers = 0;
      yield* TestClock.adjust("30 seconds");
      expect(yield* nextSnapshot).toMatchObject({ overview: { peers: [] } });

      const approverEvents = yield* Queue.unbounded<AgentLendStreamEvent>();
      const approver = yield* service.subscribe({ showsApprovals: true }).pipe(
        Stream.runForEach((event) => Queue.offer(approverEvents, event)),
        Effect.forkScoped,
      );
      const watch = yield* nextSpawned(spawned, "api approvals watch");
      yield* Queue.offer(watch.stdout, pendingApprovalLine);
      yield* Queue.take(approverEvents).pipe(
        Effect.repeat({ until: (event) => event._tag === "approvalAdded" }),
      );
      yield* Queue.offer(watch.stdout, JSON.stringify({ type: "peers_changed" }));
      expect(
        yield* Queue.take(approverEvents).pipe(
          Effect.repeat({ until: (event) => event._tag === "snapshot" }),
        ),
      ).toMatchObject({ overview: { pendingApprovals: [{ id: "a1" }] } });
      expect(yield* Queue.take(viewerEvents)).toMatchObject({
        _tag: "snapshot",
        overview: { pendingApprovals: [] },
      });

      yield* Fiber.interrupt(approver);
      expect(watch.killed).toBe(true);
      expect(yield* Queue.size(viewerEvents)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("withdraws pending approvals when the watch ends", () =>
    Effect.gen(function* () {
      const { service, spawned } = yield* setup(reply);
      const events = yield* Queue.unbounded<AgentLendStreamEvent>();
      yield* service.subscribe({ showsApprovals: true }).pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const watch = yield* nextSpawned(spawned, "api approvals watch");
      yield* Queue.offer(watch.stdout, pendingApprovalLine);
      yield* Queue.take(events).pipe(
        Effect.repeat({ until: (event) => event._tag === "approvalAdded" }),
      );
      yield* Queue.shutdown(watch.stdout);
      expect(yield* Queue.take(events)).toMatchObject({
        _tag: "approvalResolved",
        approvalId: "a1",
        approved: null,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("lets a command that never reads its input answer for itself", () =>
    Effect.gen(function* () {
      const { service } = yield* setup(
        (args) =>
          args[1] === "join"
            ? JSON.stringify({ error: { code: "denied", message: "invite expired" } })
            : reply(args),
        { brokenPipe: true },
      );
      expect(yield* service.getOverview).toMatchObject({ installed: true });
      expect(yield* Effect.flip(service.joinPeer({ invite: "alend1:x" }))).toMatchObject({
        reason: "denied",
        message: "invite expired",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("starts npm's Windows shims without passing agent-lend's arguments to a shell", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { service, spawned, binDir } = yield* setup(reply, {
        platform: "win32",
        clis: ["claude", "npm"],
      });
      const next = Queue.take(spawned);

      // Without the npm layout, only a shell can start the shim.
      yield* Effect.ignore(service.getOverview);
      const shim = yield* next;
      expect(shim.shell).toBe(true);
      expect(shim.command).toContain("agent-lend.cmd");

      const script = path.join(binDir, "node_modules", "agent-lend", "bin", "agent-lend.js");
      yield* fileSystem.makeDirectory(path.dirname(script), { recursive: true });
      yield* fileSystem.writeFileString(script, "");
      yield* service.getOverview;
      const direct = yield* next;
      expect(direct.shell).toBe(false);
      expect(direct.args).toEqual([script, "api", "overview"]);

      yield* service.subscribe({ showsApprovals: true }).pipe(Stream.runDrain, Effect.forkScoped);
      const watch = yield* next.pipe(
        Effect.repeat({ until: (process) => process.args.includes("watch") }),
      );
      expect(watch).toMatchObject({ shell: false, args: [script, "api", "approvals", "watch"] });

      const hostile = 'p1" & calc & "';
      yield* service
        .requestLease({ peerId: hostile, agent: "claude", fiveHourPct: 20, requestId: "r1" })
        .pipe(Effect.ignore, Effect.forkScoped);
      const proxy = yield* next.pipe(
        Effect.repeat({ until: (process) => process.args.includes("proxy-serve") }),
      );
      expect(proxy.shell).toBe(false);
      expect(proxy.args).toContain(hostile);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("maps agent-lend's error reply to a typed error", () =>
    Effect.gen(function* () {
      const { service } = yield* setup(reply);
      const error = yield* Effect.flip(service.updatePeerTrust({ peerId: "p1", trusted: false }));
      expect(error).toMatchObject({
        operation: "updatePeerTrust",
        reason: "command_failed",
        message: "start it first",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps watch open and decides a pending approval using a boolean flag", () =>
    Effect.gen(function* () {
      const { service, spawned } = yield* setup(reply);
      const events = yield* Queue.unbounded<AgentLendStreamEvent>();
      yield* service.subscribe({ showsApprovals: true }).pipe(
        Stream.runForEach((e) => Queue.offer(events, e)),
        Effect.forkScoped,
      );
      const watch = yield* nextSpawned(spawned, "api approvals watch");
      expect(watch.stdin).toEqual([]);
      yield* Queue.offer(watch.stdout, JSON.stringify({ type: "subscribed" }));
      yield* Queue.offer(
        watch.stdout,
        JSON.stringify({
          type: "pending",
          approval: {
            id: "a1",
            peer_id: "p1",
            peer_name: "Desk",
            agent: "codex",
            five_hour_pct: 12,
            approve_label: "Allow",
          },
        }),
      );
      expect(
        yield* Queue.take(events).pipe(Effect.repeat({ until: (e) => e._tag === "approvalAdded" })),
      ).toMatchObject({
        approval: { id: "a1", peerName: "Desk", fiveHourPct: 12, approveLabel: "Allow" },
      });
      yield* Queue.offer(
        watch.stdout,
        JSON.stringify({ type: "resolved", id: "a1", outcome: "approved_once" }),
      );
      expect(yield* Queue.take(events)).toMatchObject({
        _tag: "approvalResolved",
        approvalId: "a1",
        approved: true,
      });
      yield* service.answerApproval({ approvalId: "a2", approved: false });
      expect((yield* nextSpawned(spawned, "api approvals decide")).args).toEqual([
        "api",
        "approvals",
        "decide",
        "--id",
        "a2",
        "--approve=false",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("runs a lease as an ephemeral instance from approval to end", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { service, ephemeral, spawned, stateDir } = yield* setup(reply);
      const events = yield* Queue.unbounded<AgentLendStreamEvent>();
      yield* service.subscribe({ showsApprovals: true }).pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const nextEvent = (done: (event: AgentLendStreamEvent) => boolean) =>
        Queue.take(events).pipe(Effect.repeat({ until: done }));
      yield* nextEvent((event) => event._tag === "snapshot");

      const request = yield* service
        .requestLease({ peerId: "p1", agent: "claude", fiveHourPct: 20, requestId: "r1" })
        .pipe(Effect.forkScoped);
      const proxy = yield* nextSpawned(spawned, "api proxy-serve");
      expect(proxy.args).toEqual([
        "api",
        "proxy-serve",
        "--peer",
        "p1",
        "--agent",
        "claude",
        "--5h",
        "20",
      ]);
      expect(proxy.stdin).toEqual([]);
      yield* Queue.offer(
        proxy.stdout,
        JSON.stringify({
          type: "awaiting_approval",
          peer_id: "p1",
          peer_name: "Desk",
          agent: "claude",
        }),
      );
      const waiting = yield* nextEvent((event) => event._tag === "leaseUpdated");
      expect(waiting).toMatchObject({ lease: { leaseId: "r1", state: "awaiting_approval" } });

      yield* Queue.offer(
        proxy.stdout,
        JSON.stringify({
          type: "ready",
          lease: {
            lease_id: "L1",
            peer_name: "Desk",
            peer_id: "p1",
            agent: "claude",
            model: "sonnet",
          },
          proxy_url: "http://127.0.0.1:4100",
          secret: "s3cret",
          driver_env: { CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1" },
          wire: "anthropic",
          launch_args: [],
          driver_unset_env: ["ANTHROPIC_API_KEY"],
          status: { lease_id: "L1", state: "active" },
        }),
      );
      const result = yield* Fiber.join(request);
      const instanceId: ProviderInstanceId = agentLendInstanceIdForLease("L1");
      expect(result).toMatchObject({
        defaultModel: "sonnet",
        lease: { leaseId: "L1", instanceId, driver: "claudeAgent", state: "active" },
      });
      const instance = (yield* ephemeral.get)[instanceId];
      const homePath = (instance?.config as { homePath: string } | undefined)?.homePath ?? "";
      expect(homePath.startsWith(stateDir)).toBe(true);
      expect(yield* fileSystem.exists(homePath)).toBe(true);
      expect(instance?.displayName).toBe("Desk · Claude");

      yield* Queue.offer(
        proxy.stdout,
        JSON.stringify({
          type: "usage",
          status: { lease_id: "L1", state: "active", used_five_hour_pct: 7, five_hour_known: true },
        }),
      );
      const usage = yield* nextEvent(
        (event) => event._tag === "leaseUpdated" && event.lease.usedFiveHourPct === 7,
      );
      expect(usage).toMatchObject({ lease: { state: "active", fiveHourKnown: true } });

      // agent-lend leaves out zeros, so a reset window arrives as a missing number.
      yield* Queue.offer(
        proxy.stdout,
        JSON.stringify({
          type: "usage",
          status: { lease_id: "L1", state: "active", five_hour_known: true },
        }),
      );
      expect(yield* nextEvent((event) => event._tag === "leaseUpdated")).toMatchObject({
        lease: { usedFiveHourPct: 0, usedWeeklyPct: null, weeklyKnown: false },
      });

      yield* Queue.offer(
        proxy.stdout,
        JSON.stringify({ type: "paused", reason: "reserve", resets_at: "later" }),
      );
      expect(yield* nextEvent((e) => e._tag === "leaseUpdated")).toMatchObject({
        lease: { state: "paused", pauseReason: "reserve", resetsAt: "later" },
      });
      yield* Queue.offer(proxy.stdout, JSON.stringify({ type: "resumed" }));
      expect(yield* nextEvent((e) => e._tag === "leaseUpdated")).toMatchObject({
        lease: { state: "active", pauseReason: null, resetsAt: null },
      });
      yield* Queue.offer(proxy.stdout, JSON.stringify({ type: "ended", reason: "expired" }));
      yield* nextEvent((event) => event._tag === "leaseRemoved" && event.leaseId === "L1");
      expect((yield* ephemeral.get)[instanceId]).toBeUndefined();
      expect(yield* fileSystem.exists(homePath)).toBe(false);
      expect(proxy.killed).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("cancels a request waiting for approval and releases a live lease", () =>
    Effect.gen(function* () {
      const { service, ephemeral, spawned } = yield* setup(reply);

      const cancelled = yield* service
        .requestLease({ peerId: "p1", agent: "codex", requestId: "r2" })
        .pipe(Effect.flip, Effect.forkScoped);
      const first = yield* nextSpawned(spawned, "api proxy-serve");
      yield* Queue.offer(
        first.stdout,
        JSON.stringify({
          type: "awaiting_approval",
          peer_id: "p1",
          peer_name: "Desk",
          agent: "codex",
        }),
      );

      const outcome = yield* service
        .cancelLeaseRequest({ requestId: "r2" })
        .pipe(Effect.repeat({ until: (result) => result.cancelled }));
      expect(outcome.cancelled).toBe(true);
      expect(yield* Fiber.join(cancelled)).toMatchObject({ reason: "denied" });
      expect(first.stdin).toEqual(['{"cmd":"stop"}\n']);
      expect(first.killed).toBe(true);

      const request = yield* service
        .requestLease({ peerId: "p1", agent: "codex" })
        .pipe(Effect.forkScoped);
      const second = yield* nextSpawned(spawned, "api proxy-serve");
      yield* Queue.offer(
        second.stdout,
        JSON.stringify({
          type: "ready",
          lease: { lease_id: "L3", peer_name: "Desk", peer_id: "p1", agent: "codex" },
          proxy_url: "http://127.0.0.1:4200",
          secret: "tok",
          wire: "codex",
          driver_env: { AGENT_LEND_PROXY_TOKEN: "tok" },
          driver_unset_env: [],
          status: { lease_id: "L3", state: "active" },
          codex_launch_args: ["-c", "model_provider=agentlend"],
        }),
      );
      const { lease } = yield* Fiber.join(request);
      expect((yield* ephemeral.get)[lease.instanceId]?.driver).toBe("codex");

      yield* service.releaseLease({ leaseId: "L3" });
      expect(second.stdin).toEqual(['{"cmd":"release"}\n']);
      expect(second.killed).toBe(true);
      expect((yield* ephemeral.get)[lease.instanceId]).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses an agent T3 Code cannot run before asking agent-lend", () =>
    Effect.gen(function* () {
      const { service, spawned } = yield* setup(reply);
      const error = yield* Effect.flip(service.requestLease({ peerId: "p1", agent: "copilot" }));
      expect(error.reason).toBe("unsupported");
      expect(yield* Queue.size(spawned)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("deduplicates concurrent and repeated resumeLeaseId requests", () =>
    Effect.gen(function* () {
      const { service, ephemeral, spawned } = yield* setup(reply);

      const first = yield* service
        .requestLease({ peerId: "p1", agent: "codex", resumeLeaseId: "L9", requestId: "res-1" })
        .pipe(Effect.forkScoped);
      const proxy = yield* nextSpawned(spawned, "api proxy-serve");

      // A concurrent resume for the same lease waits on the in-flight request without spawning a second proxy.
      const second = yield* service
        .requestLease({ peerId: "p1", agent: "codex", resumeLeaseId: "L9", requestId: "res-2" })
        .pipe(Effect.forkScoped);
      expect(yield* Queue.size(spawned)).toBe(0);

      yield* Queue.offer(
        proxy.stdout,
        JSON.stringify({
          type: "ready",
          lease: {
            lease_id: "L9",
            peer_name: "Desk",
            peer_id: "p1",
            agent: "codex",
            model: "gpt-5.5",
          },
          proxy_url: "http://127.0.0.1:4300",
          secret: "tok",
          wire: "codex",
          driver_env: { AGENT_LEND_PROXY_TOKEN: "tok" },
          driver_unset_env: [],
          status: { lease_id: "L9", state: "active" },
          codex_launch_args: ["-c", "model_provider=agentlend"],
        }),
      );

      const [r1, r2] = yield* Effect.all([Fiber.join(first), Fiber.join(second)]);
      expect(r1.lease.leaseId).toBe("L9");
      expect(r2.lease.leaseId).toBe("L9");
      expect(yield* Queue.size(spawned)).toBe(0);

      // A repeated resume once L9 is already live returns the existing lease without spawning another proxy.
      const r3 = yield* service.requestLease({
        peerId: "p1",
        agent: "codex",
        resumeLeaseId: "L9",
        requestId: "res-3",
      });
      expect(r3.lease.leaseId).toBe("L9");
      expect(r3.defaultModel).toBe("gpt-5.5");
      expect(yield* Queue.size(spawned)).toBe(0);
      expect((yield* ephemeral.get)[r1.lease.instanceId]?.driver).toBe("codex");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("auto-resumes unexpired proxy leases from borrowed_leases on subscribe", () =>
    Effect.gen(function* () {
      const overviewWithProxy = JSON.stringify({
        ...JSON.parse(overviewReply),
        borrowed_leases: [
          {
            lease_id: "L-book",
            peer_id: "p1",
            peer_name: "Desk",
            agent: "codex",
            mode: "proxy",
            expires_at: "2099-01-01T00:00:00Z",
          },
        ],
      });
      const customReply: Reply = (args) => {
        if (args.join(" ").startsWith("api overview")) return overviewWithProxy;
        return reply(args);
      };
      const { service, ephemeral, spawned } = yield* setup(customReply);

      const events = yield* Queue.unbounded<AgentLendStreamEvent>();
      yield* Stream.runForEach(service.subscribe({ showsApprovals: false }), (ev) =>
        Queue.offer(events, ev),
      ).pipe(Effect.forkScoped);
      const firstSnapshot = yield* Queue.take(events);
      expect(firstSnapshot._tag).toBe("snapshot");

      const proxy = yield* nextSpawned(spawned, "api proxy-serve");
      expect(proxy.args).toContain("--resume");
      expect(proxy.args).toContain("L-book");

      yield* Queue.offer(
        proxy.stdout,
        JSON.stringify({
          type: "ready",
          lease: {
            lease_id: "L-book",
            peer_name: "Desk",
            peer_id: "p1",
            agent: "codex",
            model: "gpt-5.5",
          },
          proxy_url: "http://127.0.0.1:4301",
          secret: "tok",
          wire: "codex",
          driver_env: { AGENT_LEND_PROXY_TOKEN: "tok" },
          driver_unset_env: [],
          status: { lease_id: "L-book", state: "active" },
          codex_launch_args: ["-c", "model_provider=agentlend"],
        }),
      );

      let updated: AgentLendStreamEvent | null = null;
      for (let i = 0; i < 4; i++) {
        const ev = yield* Queue.take(events);
        if (ev._tag === "leaseUpdated" && ev.lease.leaseId === "L-book") {
          updated = ev;
          break;
        }
      }
      expect(updated?._tag).toBe("leaseUpdated");
      expect((yield* ephemeral.get)[agentLendInstanceIdForLease("L-book")]?.driver).toBe("codex");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("cancels an awaiting_approval lease immediately when releaseLease is called", () =>
    Effect.gen(function* () {
      const { service, spawned } = yield* setup(reply);

      const waiting = yield* service
        .requestLease({ peerId: "p1", agent: "claude", fiveHourPct: 20, requestId: "r-wait" })
        .pipe(Effect.forkScoped);
      const proxy = yield* nextSpawned(spawned, "api proxy-serve");

      yield* Queue.offer(
        proxy.stdout,
        JSON.stringify({
          type: "awaiting_approval",
          peer_id: "p1",
          peer_name: "Desk",
          agent: "claude",
        }),
      );
      yield* Effect.yieldNow;

      yield* service.releaseLease({ leaseId: "r-wait" });
      const exit = yield* Fiber.await(waiting);
      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
