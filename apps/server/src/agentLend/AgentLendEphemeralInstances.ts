import type {
  ProviderInstanceConfig,
  ProviderInstanceConfigMap,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

/**
 * Provider instances for live agent-lend leases. They exist only in memory: provider hydration
 * merges them over the instances settings derive, so they never reach `settings.json`. Separate
 * from `AgentLendService` because hydration builds the registry that service waits on.
 */
export class AgentLendEphemeralInstances extends Context.Service<
  AgentLendEphemeralInstances,
  {
    readonly get: Effect.Effect<ProviderInstanceConfigMap>;
    /** The current map, then every change. */
    readonly changes: Stream.Stream<ProviderInstanceConfigMap>;
    readonly put: (
      instanceId: ProviderInstanceId,
      config: ProviderInstanceConfig,
    ) => Effect.Effect<void>;
    readonly remove: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
  }
>()("t3/agentLend/AgentLendEphemeralInstances") {}

const make = Effect.gen(function* () {
  const ref = yield* SubscriptionRef.make<ProviderInstanceConfigMap>({});
  return AgentLendEphemeralInstances.of({
    get: SubscriptionRef.get(ref),
    changes: SubscriptionRef.changes(ref),
    put: Effect.fn("AgentLendEphemeralInstances.put")(function* (instanceId, config) {
      yield* SubscriptionRef.update(ref, (current) => ({ ...current, [instanceId]: config }));
    }),
    remove: Effect.fn("AgentLendEphemeralInstances.remove")(function* (instanceId) {
      yield* SubscriptionRef.update(ref, (current) => {
        if (!Object.hasOwn(current, instanceId)) return current;
        const { [instanceId]: _removed, ...rest } = current;
        return rest;
      });
    }),
  });
});

export const layer = Layer.effect(AgentLendEphemeralInstances, make);
