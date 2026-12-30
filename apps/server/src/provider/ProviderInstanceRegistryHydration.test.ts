import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { agentLendInstanceIdForLease } from "@t3tools/contracts/agentLend";
import { type ProviderInstanceConfigMap } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_SERVER_SETTINGS,
  SecretProviderKind,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";
import * as AgentLendEphemeralInstances from "../agentLend/AgentLendEphemeralInstances.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  deriveProviderInstanceConfigMap,
  layerSettingsWatcher,
} from "./ProviderInstanceRegistryHydration.ts";
import { ProviderInstanceRegistryMutator } from "./ProviderInstanceRegistryMutator.ts";

const projectId = ProjectId.make("project-a");
const instanceId = ProviderInstanceId.make("codex_work");

function settingsWith(overrides: Partial<ServerSettings>): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...overrides };
}

describe("deriveProviderInstanceConfigMap", () => {
  it("turns a machine-disabled instance on when a project enables it", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: false },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({ driver: ProviderDriverKind.make("codex"), enabled: true });
  });

  it("ignores a project override that disables an instance, leaving the machine's config in charge", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toBe(settings.providerInstances[instanceId]);
  });
});

describe("layerSettingsWatcher", () => {
  const provider = (label: string) => ({
    [SecretProviderId.make("personal")]: {
      kind: SecretProviderKind.make("one_password"),
      label,
      config: { account: "my" },
    },
  });

  const watch = (initial: ServerSettings | undefined) =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ServerSettings>();
      const reconciled = yield* Queue.unbounded<void>();
      let reloads = 0;
      const mutator = Layer.succeed(ProviderInstanceRegistryMutator, {
        reconcile: () => Queue.offer(reconciled, undefined),
        reloadSecrets: () => Effect.sync(() => void reloads++),
        rebuild: () => Effect.void,
        applySecret: () => Effect.succeed([]),
      });
      yield* Layer.build(
        layerSettingsWatcher(Stream.fromQueue(changes), initial).pipe(Layer.provide(mutator)),
      );
      return {
        reloads: () => reloads,
        // Changes run one at a time, so the repeat's reconcile means the first one's reload decision is done.
        change: (settings: ServerSettings) =>
          Queue.offerAll(changes, [settings, settings]).pipe(
            Effect.andThen(Queue.take(reconciled)),
            Effect.andThen(Queue.take(reconciled)),
          ),
      };
    });

  effectIt.effect(
    "retries unreadable secrets when a secret provider changes, not when it is renamed",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        const { reloads, change } = yield* watch(yield* settings.getSettings);

        yield* change(yield* settings.updateSettings({ secretProviders: provider("Personal") }));
        expect(reloads()).toBe(1);

        // A label is not read by any vault, so renaming a provider retries nothing.
        yield* change(yield* settings.updateSettings({ secretProviders: provider("Renamed") }));
        expect(reloads()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
  );

  effectIt.effect(
    "merges live agent-lend leases over settings and keeps them across settings saves",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        const ephemeral = yield* AgentLendEphemeralInstances.AgentLendEphemeralInstances;
        const reconciled = yield* Queue.unbounded<ProviderInstanceConfigMap>();
        const changes = yield* Queue.unbounded<ServerSettings>();
        const mutator = Layer.succeed(ProviderInstanceRegistryMutator, {
          reconcile: (configMap) => Queue.offer(reconciled, configMap),
          reloadSecrets: () => Effect.void,
          rebuild: () => Effect.void,
          applySecret: () => Effect.succeed([]),
        });
        yield* Layer.build(
          layerSettingsWatcher(Stream.fromQueue(changes), yield* settings.getSettings).pipe(
            Layer.provide(mutator),
          ),
        );
        // Reconciles can repeat the current map, so wait for the one that shows the change.
        const reconciledWhere = (done: (configMap: ProviderInstanceConfigMap) => boolean) =>
          Queue.take(reconciled).pipe(Effect.repeat({ until: done }));
        const leaseId = agentLendInstanceIdForLease("lease-1");
        const lease = { driver: ProviderDriverKind.make("claudeAgent"), enabled: true };

        yield* ephemeral.put(leaseId, lease);
        expect((yield* reconciledWhere((map) => leaseId in map))[leaseId]).toEqual(lease);
        yield* Queue.clear(reconciled);

        yield* Queue.offer(
          changes,
          yield* settings.updateSettings({ secretProviders: provider("P") }),
        );
        const afterSave = yield* Queue.take(reconciled);
        expect(afterSave[leaseId]).toEqual(lease);
        expect(afterSave[ProviderInstanceId.make("codex")]).toBeDefined();
        expect(Object.keys((yield* settings.getSettings).providerInstances)).not.toContain(leaseId);

        yield* ephemeral.remove(leaseId);
        yield* reconciledWhere((map) => !(leaseId in map));
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.merge(ServerSettingsService.layerTest(), AgentLendEphemeralInstances.layer),
        ),
      ),
  );
});
