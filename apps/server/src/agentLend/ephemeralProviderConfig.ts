import {
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
} from "@t3tools/contracts/providerInstance";
import * as Schema from "effect/Schema";

/** What `agent-lend api proxy-serve` hands over once its proxy for a lease is listening. */
export interface AgentLendProxyReady {
  readonly agent: string;
  readonly peerName: string;
  readonly proxyUrl: string;
  readonly secret: string;
  readonly wire: unknown;
  readonly driverUnsetEnv: ReadonlyArray<string>;
  readonly driverEnv: Readonly<Record<string, string>>;
  readonly codexLaunchArgs: ReadonlyArray<string>;
}

const DRIVERS: Readonly<Record<string, { readonly driver: string; readonly label: string }>> = {
  claude: { driver: "claudeAgent", label: "Claude" },
  codex: { driver: "codex", label: "Codex" },
  opencode: { driver: "opencode", label: "OpenCode" },
  "opencode-go": { driver: "opencode", label: "OpenCode" },
  agy: { driver: "antigravity", label: "Gemini" },
  gemini: { driver: "antigravity", label: "Gemini" },
};

/** The T3 driver a borrowed agent runs under, if T3 can run it. */
export const agentLendDriverForAgent = (agent: string): ProviderDriverKind | undefined => {
  const entry = Object.hasOwn(DRIVERS, agent) ? DRIVERS[agent] : undefined;
  return entry === undefined ? undefined : ProviderDriverKind.make(entry.driver);
};

const SENSITIVE_NAME = /TOKEN|KEY|SECRET|PASSWORD|AUTH|CREDENTIAL|CONFIG_CONTENT/i;
const isValidName = Schema.is(ProviderInstanceEnvironmentVariableName);

const toEnvironment = (
  env: Readonly<Record<string, string>>,
): ReadonlyArray<ProviderInstanceEnvironmentVariable> =>
  Object.entries(env)
    .filter(([name]) => isValidName(name))
    .map(([name, value]) => ({ name, value, sensitive: SENSITIVE_NAME.test(name) }));

// Single-quoted POSIX words, as `tokenizeCliArgs` reads instance launch args back.
const quoteCliArg = (arg: string): string => `'${arg.replaceAll("'", `'\\''`)}'`;

/**
 * The provider instance a ready lease runs as. Each lease gets its own home so the borrowed
 * agent never reads or writes the user's own sign-in. Undefined when T3 has no driver for it.
 */
export const buildEphemeralProviderConfig = (
  ready: AgentLendProxyReady,
  homePath: string,
): ProviderInstanceConfig | undefined => {
  const driver = agentLendDriverForAgent(ready.agent);
  if (driver === undefined) return undefined;
  if (driver === "antigravity" && ready.wire !== "gemini") return undefined;
  // Driver environments overlay the host. Blank inherited credentials before setting proxy values.
  const unset = Object.fromEntries(ready.driverUnsetEnv.map((name) => [name, ""]));
  const label = DRIVERS[ready.agent]?.label ?? ready.agent;
  const base = { driver, displayName: `${ready.peerName} · ${label}`, enabled: true } as const;
  switch (driver) {
    case "claudeAgent":
      return {
        ...base,
        config: { enabled: true, homePath },
        environment: toEnvironment({
          ...unset,
          ANTHROPIC_BASE_URL: ready.proxyUrl,
          ANTHROPIC_AUTH_TOKEN: ready.secret,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          ...ready.driverEnv,
        }),
      };
    case "codex":
      return {
        ...base,
        config: {
          enabled: true,
          homePath,
          ...(ready.codexLaunchArgs.length > 0
            ? { launchArgs: ready.codexLaunchArgs.map(quoteCliArg).join(" ") }
            : {}),
        },
        environment: toEnvironment({
          ...unset,
          AGENT_LEND_PROXY_TOKEN: ready.secret,
          ...ready.driverEnv,
        }),
      };
    case "opencode":
      return {
        ...base,
        config: { enabled: true },
        environment: toEnvironment({
          ...unset,
          XDG_CONFIG_HOME: `${homePath}/config`,
          XDG_DATA_HOME: `${homePath}/data`,
          XDG_CACHE_HOME: `${homePath}/cache`,
          XDG_STATE_HOME: `${homePath}/state`,
          ...ready.driverEnv,
        }),
      };
    default:
      return {
        ...base,
        config: { enabled: true, authMethod: "gemini-api-key", apiKey: ready.secret },
        environment: toEnvironment({
          ...unset,
          ...ready.driverEnv,
          GOOGLE_GEMINI_BASE_URL: ready.proxyUrl,
        }),
      };
  }
};
