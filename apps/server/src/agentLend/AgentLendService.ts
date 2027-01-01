import {
  agentLendInstanceIdForLease,
  AgentLendBorrowedLeaseRecord,
  AgentLendCreateInviteResult,
  AgentLendError,
  AgentLendOverview,
  AgentLendPeer,
  AgentLendPeerCatalog,
  AgentLendPendingApproval,
  type AgentLendAnswerApprovalInput,
  type AgentLendBorrowedLease,
  type AgentLendCancelLeaseRequestInput,
  type AgentLendCancelLeaseRequestResult,
  type AgentLendControlDaemonInput,
  type AgentLendErrorReason,
  type AgentLendInitInput,
  type AgentLendInstallCliResult,
  type AgentLendJoinPeerInput,
  type AgentLendJoinPeerResult,
  type AgentLendMutualPairing,
  type AgentLendPairBackInput,
  type AgentLendProbePeersInput,
  type AgentLendProbePeersResult,
  type AgentLendReleaseLeaseInput,
  type AgentLendRemovePeerInput,
  type AgentLendRequestLeaseInput,
  type AgentLendRequestLeaseResult,
  type AgentLendRevokeLeaseInput,
  type AgentLendStreamEvent,
  type AgentLendUpdateConfigInput,
  type AgentLendUpdatePeerTrustInput,
} from "@t3tools/contracts/agentLend";
import {
  ProviderDriverKind,
  type ProviderInstanceConfigMap,
} from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as RcRef from "effect/RcRef";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as AgentLendEphemeralInstances from "./AgentLendEphemeralInstances.ts";
import {
  agentLendDriverForAgent,
  buildEphemeralProviderConfig,
} from "./ephemeralProviderConfig.ts";

import {
  catalogFields,
  configPatch,
  fields,
  flags,
  leaseStatusFields,
  overviewFields,
  peerFields,
  proxyArgs,
  record,
} from "./protocol.ts";
const BINARY = "agent-lend";

/** The CLI each borrowed driver runs. Antigravity is absent: T3 Code fetches it on demand. */
const DRIVER_CLIS: Readonly<Record<string, string>> = {
  claudeAgent: "claude",
  codex: "codex",
  opencode: "opencode",
};

const mutualPairing = (reply: Readonly<Record<string, unknown>>): AgentLendMutualPairing => {
  if (reply.mutual === true) return { mutual: true, reason: null, detail: null };
  const code = reply.mutual_code;
  return {
    mutual: false,
    reason:
      code === "not_lending" || code === "friend_outdated" || code === "failed" ? code : "unknown",
    detail: typeof reply.mutual_error === "string" ? reply.mutual_error : null,
  };
};

/** The last meaningful npm error lines, for the install failure message. */
const npmErrorHint = (stderr: string) => {
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("npm error") && !line.includes("A complete log"))
    .slice(-3)
    .map((line) => line.replace(/^npm error\s*/, ""))
    .filter((line) => line !== "");
  const text = lines.join(" ").slice(0, 300);
  return text === "" ? "" : ` ${text}`;
};
const API_TIMEOUT = Duration.seconds(20);
// Lenders retry a failed usage reading after a few seconds, older versions only after a minute.
const USAGE_RETRY_DELAYS_SECONDS = [6, 8, 10, 14, 18, 20];
const PEERS_POLL_INTERVAL = Duration.seconds(30);
const PROBE_TIMEOUT = Duration.seconds(45);
// Joining also pairs back the other way, which needs a second round trip.
const JOIN_TIMEOUT = Duration.seconds(75);
const DAEMON_TIMEOUT = Duration.seconds(60);
const INSTALL_TIMEOUT = Duration.minutes(5);
// The lender answers by hand, so a request may wait a while for approval.
const LEASE_READY_TIMEOUT = Duration.minutes(15);
const INSTANCE_READY_TIMEOUT = Duration.seconds(30);
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_MESSAGE_CHARS = 300;
const WATCH_RETRY_MIN = Duration.seconds(2);
const WATCH_RETRY_MAX = Duration.seconds(60);
const FALLBACK_DRIVER = ProviderDriverKind.make("agentLend");

const CLI_REASONS: ReadonlySet<string> = new Set<AgentLendErrorReason>([
  "not_installed",
  "daemon_not_running",
  "denied",
  "timeout",
  "invalid_input",
  "unsupported",
]);

const MESSAGES: Record<AgentLendErrorReason, string> = {
  not_installed: "agent-lend is not installed on this machine.",
  daemon_not_running: "The agent-lend daemon is not running.",
  denied: "The lender declined the request.",
  timeout: "agent-lend did not answer in time.",
  invalid_input: "agent-lend rejected the request.",
  command_failed: "agent-lend failed.",
  unsupported: "T3 Code cannot run this agent through agent-lend.",
};

const failWith = (
  operation: string,
  reason: AgentLendErrorReason,
  options: { readonly message?: string | undefined; readonly cause?: unknown } = {},
) =>
  new AgentLendError({
    operation,
    reason,
    message: options.message ?? MESSAGES[reason],
    ...(options.cause === undefined ? {} : { cause: options.cause }),
  });

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseJsonLine = (line: string): Json | undefined => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const value: unknown = JSON.parse(trimmed);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
};

const boundedMessage = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0
    ? value.trim().slice(0, MAX_MESSAGE_CHARS)
    : undefined;

/** agent-lend's own error object (`{ error: { code, message } }`), as a typed error. */
const cliError = (operation: string, json: Json): AgentLendError | undefined => {
  const error = json.error;
  if (error === undefined || error === null) return undefined;
  const body = isRecord(error) ? error : { message: error };
  const code = typeof body.code === "string" ? body.code : "";
  const reason = CLI_REASONS.has(code) ? (code as AgentLendErrorReason) : "command_failed";
  return failWith(operation, reason, { message: boundedMessage(body.message) });
};

const stringRecord = (value: unknown): Record<string, string> =>
  isRecord(value)
    ? Object.fromEntries(
        Object.entries(value).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      )
    : {};

const stringArray = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const isAgentLendError = Schema.is(AgentLendError);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeRecord = Schema.decodeUnknownOption(AgentLendBorrowedLeaseRecord);
const decodeOverview = Schema.decodeUnknownEffect(
  Schema.Struct({
    ...AgentLendOverview.fields,
    borrowedLeaseBook: Schema.Array(AgentLendBorrowedLeaseRecord).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
  }),
);
const decodePeerCatalogs = Schema.decodeUnknownEffect(Schema.Array(AgentLendPeerCatalog));
const decodePeer = Schema.decodeUnknownEffect(AgentLendPeer);
const decodeInvite = Schema.decodeUnknownEffect(AgentLendCreateInviteResult);
const decodeApproval = Schema.decodeUnknownOption(AgentLendPendingApproval);

const withInstance = (record: AgentLendBorrowedLeaseRecord): AgentLendBorrowedLease => ({
  ...record,
  instanceId: agentLendInstanceIdForLease(record.leaseId),
  driver: agentLendDriverForAgent(record.agent) ?? FALLBACK_DRIVER,
});

/** Applies a usage or state event's fields over a lease; fields that do not decode are dropped. */
const patchLease = (lease: AgentLendBorrowedLease, patch: Json): AgentLendBorrowedLease => {
  const { instanceId: _instanceId, driver: _driver, ...record } = lease;
  const next = decodeRecord({ ...record, ...patch, leaseId: lease.leaseId });
  return Option.isSome(next) ? { ...lease, ...next.value } : lease;
};

const emptyOverview = (installed: boolean, binaryPath: string | null): AgentLendOverview => ({
  installed,
  version: null,
  binaryPath,
  daemon: null,
  lenderConfig: null,
  borrowerConfig: null,
  peers: [],
  activeLeases: [],
  borrowedLeaseBook: [],
  missingDrivers: [],
  pendingApprovals: [],
  doctor: [],
});

interface LiveLease {
  readonly release: Effect.Effect<void, AgentLendError>;
  readonly lease: AgentLendBorrowedLease;
  readonly scope: Scope.Closeable;
  readonly requestId: string;
}

interface PendingRequest {
  readonly scope: Scope.Closeable;
  readonly ready: Deferred.Deferred<AgentLendRequestLeaseResult, AgentLendError>;
  readonly resumeLeaseId?: string | undefined;
}

export class AgentLendService extends Context.Service<
  AgentLendService,
  {
    readonly getOverview: Effect.Effect<AgentLendOverview, AgentLendError>;
    readonly probePeers: (
      input: AgentLendProbePeersInput,
    ) => Effect.Effect<AgentLendProbePeersResult, AgentLendError>;
    /**
     * A snapshot, then live lease and peer changes. Only a subscriber that shows approval requests
     * gets them; while there is one, agent-lend stops asking on the lender's desktop.
     */
    readonly subscribe: (options: {
      readonly showsApprovals: boolean;
    }) => Stream.Stream<AgentLendStreamEvent, AgentLendError>;
    readonly requestLease: (
      input: AgentLendRequestLeaseInput,
    ) => Effect.Effect<AgentLendRequestLeaseResult, AgentLendError>;
    readonly cancelLeaseRequest: (
      input: AgentLendCancelLeaseRequestInput,
    ) => Effect.Effect<AgentLendCancelLeaseRequestResult, AgentLendError>;
    readonly releaseLease: (
      input: AgentLendReleaseLeaseInput,
    ) => Effect.Effect<void, AgentLendError>;
    readonly revokeLease: (input: AgentLendRevokeLeaseInput) => Effect.Effect<void, AgentLendError>;
    readonly createInvite: Effect.Effect<AgentLendCreateInviteResult, AgentLendError>;
    readonly joinPeer: (
      input: AgentLendJoinPeerInput,
    ) => Effect.Effect<AgentLendJoinPeerResult, AgentLendError>;
    /** Lets a friend this machine can borrow from borrow back. */
    readonly pairBack: (
      input: AgentLendPairBackInput,
    ) => Effect.Effect<AgentLendMutualPairing, AgentLendError>;
    readonly updatePeerTrust: (
      input: AgentLendUpdatePeerTrustInput,
    ) => Effect.Effect<AgentLendOverview, AgentLendError>;
    readonly removePeer: (
      input: AgentLendRemovePeerInput,
    ) => Effect.Effect<AgentLendOverview, AgentLendError>;
    readonly updateConfig: (
      input: AgentLendUpdateConfigInput,
    ) => Effect.Effect<AgentLendOverview, AgentLendError>;
    readonly init: (input: AgentLendInitInput) => Effect.Effect<AgentLendOverview, AgentLendError>;
    readonly controlDaemon: (
      input: AgentLendControlDaemonInput,
    ) => Effect.Effect<AgentLendOverview, AgentLendError>;
    readonly answerApproval: (
      input: AgentLendAnswerApprovalInput,
    ) => Effect.Effect<void, AgentLendError>;
    readonly installCli: Effect.Effect<AgentLendInstallCliResult, AgentLendError>;
    readonly getEphemeralInstanceConfigs: Effect.Effect<ProviderInstanceConfigMap>;
    readonly ephemeralInstancesChanges: Stream.Stream<ProviderInstanceConfigMap>;
  }
>()("t3/agentLend/AgentLendService") {}

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const ephemeral = yield* AgentLendEphemeralInstances.AgentLendEphemeralInstances;

  const environment = yield* HostProcess.Environment;
  const random = yield* SecureRandom.SecureRandom;
  const serviceScope = yield* Effect.scope;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();

  const events = yield* PubSub.unbounded<AgentLendStreamEvent>();
  const leases = yield* Ref.make<ReadonlyMap<string, LiveLease>>(new Map());
  const pending = yield* Ref.make<ReadonlyMap<string, PendingRequest>>(new Map());
  const autoResumed = yield* Ref.make<ReadonlySet<string>>(new Set());
  const resumableProxyIds = yield* Ref.make<ReadonlySet<string>>(new Set());
  const peerCatalogs = yield* Ref.make<ReadonlyArray<AgentLendPeerCatalog>>([]);
  const approvals = yield* Ref.make<ReadonlyMap<string, AgentLendPendingApproval>>(new Map());
  const watcher = yield* Ref.make<{
    readonly subscribers: number;
    readonly scope?: Scope.Closeable;
  }>({
    subscribers: 0,
  });
  const watcherLock = yield* Semaphore.make(1);
  const subscribers = yield* Ref.make(0);

  const publish = (event: AgentLendStreamEvent) => PubSub.publish(events, event);

  const homeDirectory = yield* HostProcess.HomeDirectory;
  const hostPlatform = yield* HostProcess.Platform;
  // npm's global prefix is often root-owned on Linux and macOS, so installs
  // fall back to ~/.local. A desktop launch may not have ~/.local/bin on
  // PATH, so look there too.
  const userPrefix = hostPlatform === "win32" ? undefined : path.join(homeDirectory, ".local");
  const lookupEnv = (() => {
    if (userPrefix === undefined) return environment;
    const userBin = path.join(userPrefix, "bin");
    const current = environment.PATH ?? "";
    if (current.split(":").includes(userBin)) return environment;
    return { ...environment, PATH: current === "" ? userBin : `${current}:${userBin}` };
  })();

  const findBinary = resolveCommandPath(BINARY, { env: lookupEnv }).pipe(
    Effect.provide(context),
    Effect.map((found) => found ?? undefined),
  );

  const lastMissingDrivers = yield* Ref.make("");
  /** Drivers a lease could need whose CLI is not on this machine. */
  const findMissingDrivers = Effect.filter(
    Object.keys(DRIVER_CLIS),
    (driver) =>
      resolveCommandPath(DRIVER_CLIS[driver]!, { env: environment }).pipe(
        Effect.provide(context),
        Effect.map((found) => found === null),
      ),
    { concurrency: "unbounded" },
  );

  const requireBinary = (operation: string) =>
    findBinary.pipe(
      Effect.filterOrFail(
        (binary): binary is string => binary !== undefined,
        () => failWith(operation, "not_installed"),
      ),
    );

  const collectText = <E>(stream: Stream.Stream<Uint8Array, E>) => {
    let bytes = 0;
    return Stream.mkString(
      Stream.decodeText(
        stream.pipe(Stream.takeWhile((chunk) => (bytes += chunk.length) <= MAX_OUTPUT_BYTES)),
      ),
    );
  };

  /**
   * npm installs `.cmd` shims on Windows, which only start through a shell.
   * Friends supply some arguments, so run the script behind the shim instead when it is there.
   */
  const makeCommand = Effect.fnUntraced(function* (
    command: string,
    args: ReadonlyArray<string>,
    options?: ChildProcess.CommandOptions,
  ) {
    let target = command;
    if (hostPlatform === "win32" && path.basename(command).toLowerCase() === `${BINARY}.cmd`) {
      const script = path.join(
        path.dirname(command),
        "node_modules",
        BINARY,
        "bin",
        `${BINARY}.js`,
      );
      if (yield* fileSystem.exists(script).pipe(Effect.orElseSucceed(() => false))) {
        target = script;
      }
    }
    const resolved = yield* resolveSpawnCommand(target, args, { env: environment }).pipe(
      Effect.provide(context),
    );
    return ChildProcess.make(resolved.command, resolved.args, {
      ...options,
      shell: resolved.shell,
    });
  });

  /** Runs one command to exit, feeding `stdin` and capturing stdout. Output never leaves this function raw. */
  const runProcess = Effect.fn("AgentLendService.runProcess")(function* (
    operation: string,
    command: string,
    args: ReadonlyArray<string>,
    stdin: string | undefined,
    timeout: Duration.Input,
  ) {
    yield* Effect.annotateCurrentSpan({ "agent_lend.operation": operation });
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          yield* makeCommand(command, args, stdin === undefined ? { stdin: "ignore" } : undefined),
        );
        // A process that exits before reading its input breaks the pipe. Its own result says why,
        // so the write only fails the run when the process cannot report.
        const write =
          stdin === undefined
            ? Effect.void
            : Stream.run(Stream.encodeText(Stream.make(stdin)), child.stdin).pipe(
                Effect.catch((error) =>
                  child.exitCode.pipe(
                    Effect.asVoid,
                    Effect.mapError(() => error),
                  ),
                ),
              );
        const [stdout, stderr, code] = yield* Effect.all(
          [collectText(child.stdout), collectText(child.stderr), child.exitCode, write],
          { concurrency: "unbounded" },
        );
        return { stdout, stderr, code: Number(code) };
      }),
    ).pipe(
      Effect.mapError((cause) => failWith(operation, "command_failed", { cause })),
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () => Effect.fail(failWith(operation, "timeout")),
      }),
    );
  });

  /** `agent-lend api <command...>` with JSON on stdin and a JSON reply on stdout. */
  const runApi = Effect.fn("AgentLendService.runApi")(function* (
    operation: string,
    command: ReadonlyArray<string>,
    stdin: string | undefined,
    timeout: Duration.Input = API_TIMEOUT,
  ) {
    const binary = yield* requireBinary(operation);
    const { stdout, code } = yield* runProcess(
      operation,
      binary,
      ["api", ...command],
      stdin,
      timeout,
    );
    const lines = stdout
      .split("\n")
      .map(parseJsonLine)
      .filter((line) => line !== undefined);
    const reply = lines.at(-1);
    if (reply !== undefined) {
      const error = cliError(operation, reply);
      if (error !== undefined) return yield* error;
    }
    if (code !== 0 || reply === undefined) {
      return yield* failWith(operation, "command_failed", {
        message: `agent-lend ${command[0]} failed${code !== 0 ? ` (exit ${code})` : ""}.`,
      });
    }
    return reply;
  });

  const decodeFailure = (operation: string) => (cause: unknown) =>
    failWith(operation, "command_failed", {
      message: "agent-lend answered in a form T3 Code does not understand.",
      cause,
    });

  const readOverview = Effect.fn("AgentLendService.getOverview")(function* (fast = false) {
    const binary = yield* findBinary;
    if (binary === undefined) return emptyOverview(false, null);
    const reply = yield* runApi(
      "getOverview",
      fast ? ["overview", "--skip-doctor"] : ["overview"],
      undefined,
    );
    const proxyBookIds = new Set<string>();
    if (Array.isArray(reply.borrowed_leases)) {
      for (const entry of reply.borrowed_leases) {
        if (
          typeof entry === "object" &&
          entry !== null &&
          (entry as Record<string, unknown>).mode === "proxy" &&
          typeof (entry as Record<string, unknown>).lease_id === "string"
        ) {
          proxyBookIds.add((entry as Record<string, unknown>).lease_id as string);
        }
      }
    }
    yield* Ref.set(resumableProxyIds, proxyBookIds);
    const missingDrivers = yield* findMissingDrivers;
    yield* Ref.set(lastMissingDrivers, missingDrivers.join());
    const decoded = yield* decodeOverview({
      ...overviewFields(reply),
      missingDrivers,
      pendingApprovals: [],
      installed: true,
      binaryPath: binary,
    }).pipe(Effect.mapError(decodeFailure("getOverview")));
    return { ...decoded, borrowedLeaseBook: decoded.borrowedLeaseBook.map(withInstance) };
  });

  const getOverview = readOverview();
  const liveLeases = Ref.get(leases).pipe(
    Effect.map((map) => [...map.values()].map((live) => live.lease)),
  );

  const publishSnapshot = Effect.fn("AgentLendService.publishSnapshot")(function* (
    overview: AgentLendOverview,
  ) {
    yield* publish({
      _tag: "snapshot",
      overview: { ...overview, pendingApprovals: [...(yield* Ref.get(approvals)).values()] },
      leases: yield* liveLeases,
      peerCatalogs: yield* Ref.get(peerCatalogs),
    });
    return overview;
  });

  /** Runs a command that changes agent-lend's state, then shares the fresh overview. */
  const mutate = (
    operation: string,
    command: ReadonlyArray<string>,
    stdin: string | undefined,
    timeout?: Duration.Input,
  ) =>
    runApi(operation, command, stdin, timeout).pipe(
      Effect.andThen(getOverview),
      Effect.flatMap(publishSnapshot),
    );

  const probeOnce = Effect.fnUntraced(function* (input: AgentLendProbePeersInput) {
    const ids = input.peerIds;
    const replies = yield* Effect.forEach(
      ids?.length ? ids : [undefined],
      (id) =>
        runApi("probePeers", ["peers", "probe", ...flags({ peer: id })], undefined, PROBE_TIMEOUT),
      { concurrency: 4 },
    );
    const result = yield* decodePeerCatalogs(replies.flatMap(catalogFields)).pipe(
      Effect.mapError(decodeFailure("probePeers")),
    );
    let catalogs = result;
    if (ids?.length) {
      // Each friend keeps its place, so rows don't move under the pointer.
      const fresh = new Map(result.map((catalog) => [catalog.peer.id, catalog]));
      const known = (yield* Ref.get(peerCatalogs)).flatMap((catalog) => {
        const next = fresh.get(catalog.peer.id);
        fresh.delete(catalog.peer.id);
        return next ? [next] : ids.includes(catalog.peer.id) ? [] : [catalog];
      });
      catalogs = [...known, ...fresh.values()];
    }
    const driversChanged =
      (yield* findMissingDrivers).join() !== (yield* Ref.get(lastMissingDrivers));
    yield* Ref.set(peerCatalogs, catalogs);
    yield* publish({ _tag: "peersUpdated", peerCatalogs: catalogs });
    // The probe drops lenders that removed this machine, and an agent may have been installed.
    const removed = replies.some(
      (reply) => Array.isArray(reply.peers) && reply.peers.some((peer) => peer?.removed === true),
    );
    if (removed || driversChanged) {
      yield* readOverview(true).pipe(Effect.flatMap(publishSnapshot), Effect.ignore);
    }
    return { peerCatalogs: result };
  });

  const isLoadingUsage = (catalog: AgentLendPeerCatalog) =>
    catalog.agents.some(
      ({ usage }) => usage !== null && usage.fiveHourPct === null && usage.weeklyPct === null,
    );
  const loadingPeerIds = Ref.get(peerCatalogs).pipe(
    Effect.map((catalogs) => catalogs.filter(isLoadingUsage).map(({ peer }) => peer.id)),
  );

  /**
   * A lender answers before its providers report usage, so numbers that were still loading are
   * read again, while anyone is subscribed, and reach clients through `peersUpdated`.
   */
  const retryLoadingUsage = Effect.gen(function* () {
    for (const seconds of USAGE_RETRY_DELAYS_SECONDS) {
      yield* Effect.sleep(Duration.seconds(seconds));
      if ((yield* Ref.get(subscribers)) === 0) return;
      const peerIds = yield* loadingPeerIds;
      if (peerIds.length === 0) return;
      yield* probeOnce({ peerIds }).pipe(Effect.ignore);
    }
  });
  const usageRetryPending = yield* Ref.make(false);
  const probePeers = Effect.fn("AgentLendService.probePeers")(function* (
    input: AgentLendProbePeersInput,
  ) {
    const result = yield* probeOnce(input);
    if (
      result.peerCatalogs.some(isLoadingUsage) &&
      !(yield* Ref.getAndSet(usageRetryPending, true))
    ) {
      yield* retryLoadingUsage.pipe(
        Effect.ensuring(Ref.set(usageRetryPending, false)),
        Effect.forkIn(serviceScope),
      );
    }
    return result;
  });

  const homePathFor = (lease: AgentLendBorrowedLease) =>
    path.join(config.stateDir, "agent-lend", "homes", lease.instanceId);

  const setLease = (
    requestId: string,
    scope: Scope.Closeable,
    lease: AgentLendBorrowedLease,
    release: LiveLease["release"],
  ) =>
    Ref.update(leases, (map) =>
      new Map(map).set(lease.leaseId, { lease, scope, requestId, release }),
    ).pipe(Effect.andThen(publish({ _tag: "leaseUpdated", lease })));

  const resolveDefaultModel = Effect.fnUntraced(function* (lease: AgentLendBorrowedLease) {
    const instance = yield* registry.getInstance(lease.instanceId);
    const model =
      lease.model ??
      lease.allowedModels[0] ??
      (instance ? (yield* instance.snapshot.getSnapshot).models[0]?.slug : undefined);
    return model ?? "";
  });

  const dropLease = Effect.fn("AgentLendService.dropLease")(function* (
    leaseId: string,
    requestId: string,
  ) {
    const removed = yield* Ref.modify(leases, (map) => {
      const live = map.get(leaseId);
      if (live === undefined || live.requestId !== requestId) {
        return [undefined, map] as const;
      }
      const next = new Map(map);
      next.delete(leaseId);
      return [live, next] as const;
    });
    if (removed === undefined) return;
    yield* publish({ _tag: "leaseRemoved", leaseId, instanceId: removed.lease.instanceId });
  });

  /** Removes the lease's provider instance and its home if still owned by this request. Safe to run more than once. */
  const teardownLease = Effect.fn("AgentLendService.teardownLease")(function* (
    lease: AgentLendBorrowedLease,
    requestId: string,
  ) {
    const live = (yield* Ref.get(leases)).get(lease.leaseId);
    if (live !== undefined && live.requestId !== requestId) return;
    yield* ephemeral.remove(lease.instanceId);
    yield* fileSystem.remove(homePathFor(lease), { recursive: true }).pipe(Effect.ignoreCause);
    yield* dropLease(lease.leaseId, requestId);
  });

  const forgetPending = (requestId: string) =>
    Ref.update(pending, (map) => {
      const next = new Map(map);
      next.delete(requestId);
      return next;
    });

  /** Publishes the instance and resolves once the registry runs it. */
  const materialize = Effect.fn("AgentLendService.materialize")(function* (
    lease: AgentLendBorrowedLease,
    ready: Json,
  ) {
    const homePath = homePathFor(lease);
    yield* fileSystem
      .makeDirectory(homePath, { recursive: true })
      .pipe(Effect.mapError((cause) => failWith("requestLease", "command_failed", { cause })));
    const proxyUrl = ready.proxy_url;
    const secret = ready.secret;
    if (typeof proxyUrl !== "string" || typeof secret !== "string") {
      return yield* failWith("requestLease", "command_failed", {
        message: "agent-lend did not report the lease's proxy.",
      });
    }
    const instance = buildEphemeralProviderConfig(
      {
        agent: lease.agent,
        peerName: lease.peerName,
        proxyUrl,
        secret,
        driverEnv: stringRecord(ready.driver_env),
        driverUnsetEnv: stringArray(ready.driver_unset_env),
        wire: ready.wire,
        codexLaunchArgs: stringArray(ready.codex_launch_args ?? ready.launch_args),
      },
      homePath,
    );
    if (instance === undefined) return yield* failWith("requestLease", "unsupported");
    yield* Effect.scoped(
      Effect.gen(function* () {
        // Subscribed before the put so the registry's change is not missed.
        const changes = yield* registry.subscribeChanges;
        yield* ephemeral.put(lease.instanceId, instance);
        if ((yield* registry.getInstance(lease.instanceId)) !== undefined) return;
        yield* Stream.fromSubscription(changes).pipe(
          Stream.mapEffect(() => registry.getInstance(lease.instanceId)),
          Stream.takeUntil((found) => found !== undefined),
          Stream.runDrain,
        );
      }),
    ).pipe(
      Effect.timeoutOrElse({
        duration: INSTANCE_READY_TIMEOUT,
        orElse: () =>
          Effect.fail(
            failWith("requestLease", "command_failed", {
              message: "T3 Code could not start a provider for this lease.",
            }),
          ),
      }),
    );
  });

  const runLease = Effect.fn("AgentLendService.runLease")(function* (
    binary: string,
    input: AgentLendRequestLeaseInput,
    requestId: string,
    scope: Scope.Closeable,
    ready: Deferred.Deferred<AgentLendRequestLeaseResult, AgentLendError>,
  ) {
    const base = (leaseId: string, json: Json): AgentLendBorrowedLease =>
      patchLease(
        withInstance({
          leaseId,
          peerId: input.peerId,
          peerName: input.peerId,
          agent: input.agent,
          provider: input.provider ?? null,
          model: input.model ?? null,
          allowedModels: [],
          state: "starting",
          pauseReason: null,
          resetsAt: null,
          expiresAt: null,
          usedFiveHourPct: null,
          fiveHourCapPct: null,
          usedWeeklyPct: null,
          weeklyCapPct: null,
          usedUsd: null,
          maxUsd: null,
          usedTokens: null,
          maxTokens: null,
          fiveHourKnown: false,
          weeklyKnown: false,
        }),
        json,
      );
    let release: LiveLease["release"] = Effect.fail(failWith("releaseLease", "invalid_input"));
    const released = yield* Deferred.make<void, AgentLendError>();
    let releasing = false;
    let resumable = false;
    let current: AgentLendBorrowedLease | undefined;
    // Shares runLease's span: it runs once per proxy event.
    const update = Effect.fnUntraced(function* (lease: AgentLendBorrowedLease) {
      if (current !== undefined && current.leaseId !== lease.leaseId) {
        yield* dropLease(current.leaseId, requestId);
      }
      current = lease;
      yield* setLease(requestId, scope, lease, release);
    });

    // Per-line handling shares runLease's span. Answers whether the lease is over.
    const onLine = Effect.fnUntraced(function* (json: Json) {
      const leaseJson = { ...fields(json.lease), ...leaseStatusFields(json.status) };
      const knownId = typeof leaseJson.leaseId === "string" ? leaseJson.leaseId : undefined;
      if (json.error !== undefined && json.type !== "error") json = { ...json, type: "error" };
      switch (json.type) {
        case "awaiting_approval": {
          const lease = base(requestId, { ...fields(json), state: "awaiting_approval" });
          yield* update(lease);
          return false;
        }
        case "ready": {
          if (!knownId) return yield* failWith("requestLease", "command_failed");
          const existing = (yield* Ref.get(leases)).get(knownId);
          if (existing !== undefined && existing.requestId !== requestId) {
            yield* Deferred.succeed(ready, {
              lease: existing.lease,
              defaultModel: yield* resolveDefaultModel(existing.lease),
            });
            return true;
          }
          const lease = base(knownId, {
            ...leaseJson,
            state: leaseJson.state === "paused" ? "paused" : "active",
            pauseReason: leaseJson.reason ?? null,
          });
          if (current && current.leaseId !== lease.leaseId) {
            yield* dropLease(current.leaseId, requestId);
          }
          current = lease;
          yield* materialize(lease, json);
          yield* update(lease);

          yield* Deferred.succeed(ready, {
            lease,
            defaultModel: yield* resolveDefaultModel(lease),
          });
          return false;
        }
        case "usage":
        case "paused":
        case "resumed": {
          if (current === undefined) return false;
          const state =
            json.type === "usage" ? current.state : json.type === "paused" ? "paused" : "active";
          const pauseReason = json.type === "resumed" ? null : json.reason;
          yield* update(
            patchLease(current, {
              ...leaseJson,
              ...fields(json),
              ...(json.type === "resumed" ? { resetsAt: null } : {}),
              state,
              ...(pauseReason === undefined ? {} : { pauseReason }),
            }),
          );
          return false;
        }
        case "ended":
          resumable = json.resumable === true;
          if (releasing && !resumable) yield* Deferred.succeed(released, undefined);
          return true;
        case "stopped":
          return true;
        case "error": {
          const error =
            cliError(releasing ? "releaseLease" : "requestLease", json) ??
            failWith("requestLease", "command_failed");
          if (releasing) yield* Deferred.fail(released, error);
          yield* Deferred.fail(ready, error);
          return true;
        }
        default:
          return false;
      }
    });

    const run = Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          yield* makeCommand(binary, ["api", "proxy-serve", ...proxyArgs(input)], {
            stdin: { stream: "pipe", endOnDone: false },
          }),
        );
        const send = (cmd: "stop" | "release") =>
          Stream.run(Stream.encodeText(Stream.make(`{"cmd":"${cmd}"}\n`)), child.stdin);
        release = Effect.gen(function* () {
          if (!releasing) {
            releasing = true;
            yield* send("release").pipe(
              Effect.mapError(() => failWith("releaseLease", "command_failed")),
            );
          }
          yield* Deferred.await(released).pipe(
            Effect.timeoutOrElse({
              duration: API_TIMEOUT,
              orElse: () => Effect.fail(failWith("releaseLease", "timeout")),
            }),
          );
        });
        yield* Effect.addFinalizer((exit) =>
          Exit.isFailure(exit) && !releasing ? send("stop").pipe(Effect.ignore) : Effect.void,
        );
        yield* Effect.forkScoped(Stream.runDrain(child.stderr));
        yield* Stream.splitLines(Stream.decodeText(child.stdout)).pipe(
          Stream.mapEffect((line) => {
            const json = parseJsonLine(line);
            return json === undefined ? Effect.succeed(false) : onLine(json);
          }),
          Stream.takeUntil((over) => over),
          Stream.runDrain,
        );
      }),
    );
    yield* run.pipe(
      Effect.mapError((cause) =>
        isAgentLendError(cause)
          ? cause
          : failWith("requestLease", "command_failed", {
              message: "agent-lend stopped before the lease was ready.",
              cause,
            }),
      ),
      Effect.catch((error) => Deferred.fail(ready, error)),
      Effect.ensuring(
        Effect.gen(function* () {
          yield* Deferred.fail(
            ready,
            failWith("requestLease", "command_failed", {
              message: "agent-lend stopped before the lease was ready.",
            }),
          );
          yield* Deferred.fail(released, failWith("releaseLease", "command_failed"));
          yield* forgetPending(requestId);
          if (current !== undefined) {
            const leaseId = current.leaseId;
            yield* Ref.update(pending, (map) => {
              const next = new Map(map);
              next.delete(leaseId);
              return next;
            });
            yield* teardownLease(current, requestId);
            if (resumable)
              yield* readOverview(true).pipe(Effect.flatMap(publishSnapshot), Effect.ignore);
          }
          // Detach scope closure so naturally ended or failed leases release their child scope without self-interrupting this finalizer.
          yield* Scope.close(scope, Exit.void).pipe(Effect.forkDetach);
        }),
      ),
    );
  });

  const closeRequest = (scope: Scope.Closeable) => Scope.close(scope, Exit.void);

  const cancelLeaseRequest = Effect.fn("AgentLendService.cancelLeaseRequest")(function* (
    input: AgentLendCancelLeaseRequestInput,
  ) {
    const entry = (yield* Ref.get(pending)).get(input.requestId);
    if (entry === undefined || (yield* Deferred.isDone(entry.ready))) return { cancelled: false };
    yield* Deferred.fail(
      entry.ready,
      failWith("requestLease", "denied", { message: "The request was cancelled." }),
    );
    yield* closeRequest(entry.scope);
    return { cancelled: true };
  });

  const requestLease = Effect.fn("AgentLendService.requestLease")(function* (
    input: AgentLendRequestLeaseInput,
  ) {
    yield* Effect.annotateCurrentSpan({ "agent_lend.agent": input.agent });
    if (agentLendDriverForAgent(input.agent) === undefined) {
      return yield* failWith("requestLease", "unsupported");
    }
    if (input.resumeLeaseId !== undefined) {
      const existing = (yield* Ref.get(leases)).get(input.resumeLeaseId);
      if (existing !== undefined) {
        return {
          lease: existing.lease,
          defaultModel: yield* resolveDefaultModel(existing.lease),
        };
      }
    }
    // Refused before the friend is asked. A resumed lease was already granted.
    const cli = DRIVER_CLIS[agentLendDriverForAgent(input.agent)!];
    if (input.resumeLeaseId === undefined && cli !== undefined) {
      if (
        (yield* resolveCommandPath(cli, { env: environment }).pipe(Effect.provide(context))) ===
        null
      ) {
        return yield* failWith("requestLease", "unsupported", {
          message: `Borrowed agents run on this computer. Install ${cli} here first, then borrow it.`,
        });
      }
    }
    const binary = yield* requireBinary("requestLease");
    const requestId = input.requestId ?? (yield* random.uuidV4());
    const scope = yield* Scope.fork(serviceScope);
    const ready = yield* Deferred.make<AgentLendRequestLeaseResult, AgentLendError>();
    type LeaseReservation =
      | { readonly _tag: "duplicateRequestId" }
      | { readonly _tag: "duplicateResume"; readonly entry: PendingRequest }
      | { readonly _tag: "reserved" };
    const reservation = yield* Ref.modify(
      pending,
      (map): readonly [LeaseReservation, ReadonlyMap<string, PendingRequest>] => {
        if (map.has(requestId)) {
          return [{ _tag: "duplicateRequestId" }, map];
        }
        if (input.resumeLeaseId !== undefined) {
          for (const entry of map.values()) {
            if (entry.resumeLeaseId === input.resumeLeaseId) {
              return [{ _tag: "duplicateResume", entry }, map];
            }
          }
        }
        return [
          { _tag: "reserved" },
          new Map(map).set(requestId, { scope, ready, resumeLeaseId: input.resumeLeaseId }),
        ];
      },
    );
    if (reservation._tag === "duplicateRequestId") {
      yield* closeRequest(scope);
      return yield* failWith("requestLease", "invalid_input", {
        message: "A request with this id is already waiting.",
      });
    }
    if (reservation._tag === "duplicateResume") {
      yield* closeRequest(scope);
      return yield* Deferred.await(reservation.entry.ready).pipe(
        Effect.timeoutOrElse({
          duration: LEASE_READY_TIMEOUT,
          orElse: () => Effect.fail(failWith("requestLease", "timeout")),
        }),
      );
    }
    if (input.resumeLeaseId !== undefined) {
      const existing = (yield* Ref.get(leases)).get(input.resumeLeaseId);
      if (existing !== undefined) {
        yield* forgetPending(requestId);
        yield* closeRequest(scope);
        return {
          lease: existing.lease,
          defaultModel: yield* resolveDefaultModel(existing.lease),
        };
      }
    }
    yield* runLease(binary, input, requestId, scope, ready).pipe(Effect.forkIn(scope));
    return yield* Deferred.await(ready).pipe(
      Effect.timeoutOrElse({
        duration: LEASE_READY_TIMEOUT,
        orElse: () =>
          closeRequest(scope).pipe(
            Effect.andThen(Effect.fail(failWith("requestLease", "timeout"))),
          ),
      }),
      // A caller that goes away before the lease is ready withdraws the request.
      Effect.onInterrupt(() =>
        Deferred.isDone(ready).pipe(
          Effect.flatMap((done) => (done ? Effect.void : closeRequest(scope))),
        ),
      ),
      Effect.ensuring(forgetPending(requestId)),
    );
  });

  const releaseLease = Effect.fn("AgentLendService.releaseLease")(function* (
    input: AgentLendReleaseLeaseInput,
  ) {
    const live = (yield* Ref.get(leases)).get(input.leaseId);
    if (live !== undefined) {
      if (live.lease.state === "awaiting_approval") {
        yield* cancelLeaseRequest({ requestId: live.requestId });
        return;
      }
      yield* live.release;
      yield* closeRequest(live.scope);
      yield* readOverview(true).pipe(Effect.flatMap(publishSnapshot), Effect.ignore);
      return;
    }
    yield* runApi("releaseLease", ["release", "--lease", input.leaseId], undefined);
    yield* readOverview(true).pipe(Effect.flatMap(publishSnapshot), Effect.ignore);
  });

  const clearApprovals = Ref.getAndSet(approvals, new Map()).pipe(
    Effect.flatMap((before) =>
      Effect.forEach(
        before.keys(),
        (approvalId) => publish({ _tag: "approvalResolved", approvalId, approved: null }),
        { discard: true },
      ),
    ),
  );

  const applyApprovalLine = Effect.fnUntraced(function* (json: Json) {
    switch (json.type) {
      case "subscribed":
        return yield* clearApprovals;
      case "pending": {
        const approval = decodeApproval(fields(json.approval));
        if (Option.isNone(approval)) return;
        yield* Ref.update(approvals, (map) => new Map(map).set(approval.value.id, approval.value));
        return yield* publish({ _tag: "approvalAdded", approval: approval.value });
      }
      case "resolved": {
        const approvalId = json.id;
        if (typeof approvalId !== "string") return;
        yield* Ref.update(approvals, (map) => {
          const next = new Map(map);
          next.delete(approvalId);
          return next;
        });
        const approved =
          json.outcome === "approved_once" || json.outcome === "approved_always"
            ? true
            : json.outcome === "denied"
              ? false
              : null;
        return yield* publish({
          _tag: "approvalResolved",
          approvalId,
          approved: typeof approved === "boolean" ? approved : null,
        });
      }
      case "peers_changed":
        // A friend paired with or removed this machine.
        return yield* readOverview(true).pipe(Effect.flatMap(publishSnapshot), Effect.ignore);
      default:
        return;
    }
  });

  const watchApprovalsOnce = Effect.gen(function* () {
    const binary = yield* requireBinary("approvalsWatch");
    yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner
          .spawn(yield* makeCommand(binary, ["api", "approvals", "watch"]))
          .pipe(
            Effect.mapError((cause) => failWith("approvalsWatch", "command_failed", { cause })),
          );

        yield* Effect.forkScoped(Stream.runDrain(child.stderr));
        yield* Stream.splitLines(Stream.decodeText(child.stdout)).pipe(
          Stream.runForEach((line) => {
            const json = parseJsonLine(line);
            return json === undefined ? Effect.void : applyApprovalLine(json);
          }),
          Effect.ignore,
        );
      }),
    );
    // Nothing can answer these requests, or hear their outcome, once the watch or daemon is gone.
  }).pipe(Effect.ensuring(clearApprovals));

  // Restarts the watch while anyone listens: the daemon may stop, start or be installed later.
  const watchApprovals = Effect.gen(function* () {
    let delay = WATCH_RETRY_MIN;
    while (true) {
      const started = yield* Clock.currentTimeMillis;
      yield* watchApprovalsOnce.pipe(Effect.ignore);
      // A watch that ran a while means the daemon was up: retry quickly next time.
      if ((yield* Clock.currentTimeMillis) - started > Duration.toMillis(WATCH_RETRY_MAX)) {
        delay = WATCH_RETRY_MIN;
      }
      yield* Effect.sleep(delay);
      delay = Duration.min(Duration.times(delay, 2), WATCH_RETRY_MAX);
    }
  }).pipe(Effect.withSpan("AgentLendService.watchApprovals"));

  const acquireWatcher = watcherLock.withPermits(1)(
    Effect.gen(function* () {
      const state = yield* Ref.get(watcher);
      if (state.scope !== undefined) {
        return yield* Ref.set(watcher, { ...state, subscribers: state.subscribers + 1 });
      }
      const scope = yield* Scope.fork(serviceScope);
      yield* watchApprovals.pipe(Effect.forkIn(scope));
      yield* Ref.set(watcher, { subscribers: state.subscribers + 1, scope });
    }),
  );

  const releaseWatcher = watcherLock.withPermits(1)(
    Effect.gen(function* () {
      const state = yield* Ref.get(watcher);
      const subscribers = Math.max(0, state.subscribers - 1);
      if (subscribers > 0 || state.scope === undefined) {
        return yield* Ref.set(watcher, { ...state, subscribers });
      }
      yield* Ref.set(watcher, { subscribers: 0 });
      yield* Scope.close(state.scope, Exit.void);
    }),
  );

  /**
   * agent-lend only reports peer changes to whoever shows approval requests, so without such a
   * client the others learn about them by looking.
   */
  const peersPoll = yield* RcRef.make({
    acquire: Effect.gen(function* () {
      let seen = "";
      while (true) {
        yield* Effect.sleep(PEERS_POLL_INTERVAL);
        if ((yield* Ref.get(watcher)).scope !== undefined) continue;
        yield* readOverview(true).pipe(
          Effect.flatMap((overview) => {
            const next = JSON.stringify(overview);
            if (next === seen) return Effect.void;
            seen = next;
            return publishSnapshot(overview);
          }),
          Effect.ignore,
        );
      }
    }).pipe(Effect.withSpan("AgentLendService.pollPeers"), Effect.forkScoped),
  });

  /** Reconnects unexpired proxy leases recorded in `borrowed_leases.json` once per server boot. */
  const resumeBookLeases = Effect.fn("AgentLendService.resumeBookLeases")(function* (
    overview: AgentLendOverview,
  ) {
    if (!overview.installed || overview.borrowedLeaseBook.length === 0) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const active = yield* Ref.get(leases);
    const proxyIds = yield* Ref.get(resumableProxyIds);
    for (const record of overview.borrowedLeaseBook) {
      if (!proxyIds.has(record.leaseId) || record.state === "ended") continue;
      if (agentLendDriverForAgent(record.agent) === undefined) continue;
      if (record.expiresAt !== null) {
        const at = Date.parse(record.expiresAt);
        if (!Number.isNaN(at) && at <= nowMs) continue;
      }
      if (active.has(record.leaseId)) continue;
      const shouldResume = yield* Ref.modify(autoResumed, (seen) =>
        seen.has(record.leaseId)
          ? ([false, seen] as const)
          : ([true, new Set(seen).add(record.leaseId)] as const),
      );
      if (!shouldResume) continue;
      yield* requestLease({
        peerId: record.peerId,
        agent: record.agent,
        ...(record.provider ? { provider: record.provider } : {}),
        resumeLeaseId: record.leaseId,
        requestId: `resume-${record.leaseId}`,
      }).pipe(
        Effect.catch(() => readOverview(true).pipe(Effect.flatMap(publishSnapshot), Effect.ignore)),
        Effect.forkIn(serviceScope),
      );
    }
  });

  /** What a client that does not show approval requests may see of an event. */
  const withoutApprovals = (event: AgentLendStreamEvent): ReadonlyArray<AgentLendStreamEvent> => {
    if (event._tag === "approvalAdded" || event._tag === "approvalResolved") return [];
    if (event._tag !== "snapshot") return [event];
    return [{ ...event, overview: { ...event.overview, pendingApprovals: [] } }];
  };

  const subscribe: AgentLendService["Service"]["subscribe"] = ({ showsApprovals }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(events);
        yield* Effect.acquireRelease(
          Ref.update(subscribers, (count) => count + 1),
          () => Ref.update(subscribers, (count) => count - 1),
        );
        if (showsApprovals) yield* Effect.acquireRelease(acquireWatcher, () => releaseWatcher);
        else yield* RcRef.get(peersPoll);
        // The feed stays up when agent-lend is missing or failing, so clients can offer the fix.
        const overview = yield* readOverview(true).pipe(
          Effect.catchCause(() =>
            findBinary.pipe(
              Effect.map((binary) => emptyOverview(binary !== undefined, binary ?? null)),
            ),
          ),
        );
        yield* resumeBookLeases(overview);
        const snapshot: AgentLendStreamEvent = {
          _tag: "snapshot",
          overview: { ...overview, pendingApprovals: [...(yield* Ref.get(approvals)).values()] },
          leases: yield* liveLeases,
          peerCatalogs: yield* Ref.get(peerCatalogs),
        };
        const feed = Stream.concat(Stream.make(snapshot), Stream.fromSubscription(subscription));
        return showsApprovals
          ? feed
          : feed.pipe(Stream.flatMap((event) => Stream.fromIterable(withoutApprovals(event))));
      }),
    );

  const answerApproval = Effect.fn("AgentLendService.answerApproval")(function* (
    input: AgentLendAnswerApprovalInput,
  ) {
    yield* runApi(
      "answerApproval",
      ["approvals", "decide", "--id", input.approvalId, `--approve=${input.approved}`],
      undefined,
    );
    yield* applyApprovalLine({
      type: "resolved",
      id: input.approvalId,
      outcome: input.approved ? "approved_once" : "denied",
    });
  });

  const installCli = Effect.fn("AgentLendService.installCli")(function* () {
    const npm = yield* resolveCommandPath("npm", { env: environment }).pipe(
      Effect.provide(context),
    );
    if (npm === null) {
      return yield* failWith("installCli", "unsupported", {
        message: "npm is not available on this machine, so agent-lend cannot be installed.",
      });
    }
    const install = (prefixArgs: ReadonlyArray<string>) =>
      runProcess(
        "installCli",
        npm,
        ["install", "-g", ...prefixArgs, BINARY],
        undefined,
        INSTALL_TIMEOUT,
      );
    let result = yield* install([]);
    if (result.code !== 0 && userPrefix !== undefined) {
      result = yield* install(["--prefix", userPrefix]);
    }
    if (result.code !== 0) {
      return yield* failWith("installCli", "command_failed", {
        message: `npm install -g ${BINARY} failed (exit ${result.code}).${npmErrorHint(result.stderr)}`,
      });
    }
    const overview = yield* getOverview.pipe(
      Effect.catchCause(() =>
        findBinary.pipe(
          Effect.map((binary) => emptyOverview(binary !== undefined, binary ?? null)),
        ),
      ),
    );
    yield* publishSnapshot(overview);
    return {
      installed: overview.installed,
      version: overview.version,
      binaryPath: overview.binaryPath,
    };
  });

  return AgentLendService.of({
    getOverview,
    probePeers,
    subscribe,
    requestLease,
    cancelLeaseRequest,
    releaseLease,
    revokeLease: Effect.fn("AgentLendService.revokeLease")(function* (input) {
      yield* runApi("revokeLease", ["revoke", "--lease", input.leaseId], undefined);
      yield* getOverview.pipe(Effect.flatMap(publishSnapshot), Effect.ignore);
    }),
    // The invite is a credential: it is returned once and never logged or published.
    createInvite: runApi("createInvite", ["invite"], undefined).pipe(
      Effect.flatMap((reply) =>
        decodeInvite({
          invite: reply.invite_token || reply.command,
          expiresAt: record(reply.pair).expires_at ?? null,
        }).pipe(Effect.mapError(decodeFailure("createInvite"))),
      ),
      Effect.withSpan("AgentLendService.createInvite"),
    ),
    joinPeer: Effect.fn("AgentLendService.joinPeer")(function* (input) {
      const reply = yield* runApi(
        "joinPeer",
        ["join", "--invite", "-", ...flags({ alias: input.name })],
        input.invite,
        JOIN_TIMEOUT,
      );
      const peer = yield* decodePeer(peerFields(reply.peer)).pipe(
        Effect.mapError(decodeFailure("joinPeer")),
      );
      yield* getOverview.pipe(Effect.flatMap(publishSnapshot), Effect.ignore);
      // Load the new friend's agents now so the picker isn't empty or stale
      // the first time it opens.
      yield* probePeers({ peerIds: [peer.id] }).pipe(Effect.ignore, Effect.forkIn(serviceScope));
      return { ...peer, pairing: mutualPairing(reply) };
    }),
    pairBack: Effect.fn("AgentLendService.pairBack")(function* (input) {
      const reply = yield* runApi(
        "pairBack",
        ["peer", "pair-back", "--peer", input.peerId],
        undefined,
        JOIN_TIMEOUT,
      );
      yield* getOverview.pipe(Effect.flatMap(publishSnapshot), Effect.ignore);
      return mutualPairing(reply);
    }),
    updatePeerTrust: Effect.fn("AgentLendService.updatePeerTrust")(function* (input) {
      const rule = input.autoApprove;
      return yield* mutate(
        "updatePeerTrust",
        [
          "peer",
          "trust",
          "--peer",
          input.peerId,
          `--enabled=${rule?.enabled ?? input.trusted ?? false}`,
          ...flags({
            "max-hours": rule?.maxHours,
            "max-5h": rule?.maxFiveHourPct,
            "max-weekly": rule?.maxWeeklyPct,
            "max-usd": rule?.maxUsd,
            "allowed-agents": rule?.allowedAgents.join(","),
          }),
        ],
        undefined,
      );
    }),
    removePeer: Effect.fn("AgentLendService.removePeer")(function* (input) {
      return yield* mutate("removePeer", ["peer", "remove", "--peer", input.peerId], undefined);
    }),
    updateConfig: Effect.fn("AgentLendService.updateConfig")(function* (input) {
      const patch = yield* encodeJson(configPatch(input)).pipe(
        Effect.mapError(decodeFailure("updateConfig")),
      );
      yield* runApi("updateConfig", ["config", "set", "--json", patch], undefined);
      if (input.lender?.enabled !== undefined)
        return yield* mutate(
          "updateConfig",
          ["service", input.lender.enabled ? "start" : "stop"],
          undefined,
          DAEMON_TIMEOUT,
        );
      return yield* publishSnapshot(yield* getOverview);
    }),
    init: Effect.fn("AgentLendService.init")(function* (input) {
      yield* runApi("init", ["init", ...flags({ name: input.name })], undefined);
      if (input.lend) return yield* mutate("init", ["service", "start"], undefined, DAEMON_TIMEOUT);
      return yield* publishSnapshot(yield* getOverview);
    }),
    controlDaemon: Effect.fn("AgentLendService.controlDaemon")(function* (input) {
      return yield* mutate("controlDaemon", ["service", input.action], undefined, DAEMON_TIMEOUT);
    }),
    answerApproval,
    installCli: installCli(),
    getEphemeralInstanceConfigs: ephemeral.get,
    ephemeralInstancesChanges: ephemeral.changes,
  });
});

export const layer = Layer.effect(AgentLendService, make);
