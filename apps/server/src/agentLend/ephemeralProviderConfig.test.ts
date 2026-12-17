import { describe, expect, it } from "vite-plus/test";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";

import {
  agentLendDriverForAgent,
  buildEphemeralProviderConfig,
  type AgentLendProxyReady,
} from "./ephemeralProviderConfig.ts";

const ready = (agent: string, extra: Partial<AgentLendProxyReady> = {}): AgentLendProxyReady => ({
  agent,
  peerName: "Desk",
  proxyUrl: "http://127.0.0.1:4100",
  secret: "s3cret",
  wire:
    agent === "agy"
      ? "gemini"
      : agent === "claude"
        ? "anthropic"
        : agent === "codex"
          ? "codex"
          : "openai",
  driverUnsetEnv: [],
  driverEnv: {},
  codexLaunchArgs: [],
  ...extra,
});

const env = (config: ReturnType<typeof buildEphemeralProviderConfig>) =>
  Object.fromEntries((config?.environment ?? []).map((v) => [v.name, v]));

describe("buildEphemeralProviderConfig", () => {
  it("points Claude at the proxy from its own home, with the token marked secret", () => {
    const config = buildEphemeralProviderConfig(
      ready("claude", {
        driverUnsetEnv: ["ANTHROPIC_API_KEY"],
        driverEnv: { CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1" },
      }),
      "/state/agent-lend/homes/agentlend_l1",
    );
    expect(config).toMatchObject({
      driver: "claudeAgent",
      displayName: "Desk · Claude",
      enabled: true,
      config: { enabled: true, homePath: "/state/agent-lend/homes/agentlend_l1" },
    });
    const vars = env(config);
    expect(vars.ANTHROPIC_API_KEY?.value).toBe("");
    expect(vars.ANTHROPIC_BASE_URL).toMatchObject({
      value: "http://127.0.0.1:4100",
      sensitive: false,
    });
    expect(vars.ANTHROPIC_AUTH_TOKEN).toMatchObject({ value: "s3cret", sensitive: true });
    expect(vars.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC?.value).toBe("1");
    expect(vars.CLAUDE_CODE_DISABLE_TERMINAL_TITLE?.value).toBe("1");
  });

  it("quotes Codex launch args so they read back unchanged", () => {
    const args = [
      "-c",
      `shell_environment_policy.filters={"AGENT_LEND_PROXY_TOKEN"="exclude"}`,
      "-c",
      "a='b c'",
    ];
    const config = buildEphemeralProviderConfig(ready("codex", { codexLaunchArgs: args }), "/h");
    expect(config?.driver).toBe("codex");
    const launchArgs = (config?.config as { launchArgs: string } | undefined)?.launchArgs;
    expect(tokenizeCliArgs(launchArgs)).toEqual(args);
    expect(env(config).AGENT_LEND_PROXY_TOKEN).toMatchObject({ value: "s3cret", sensitive: true });
  });

  it("isolates OpenCode in the lease home unless agent-lend names its own dirs", () => {
    const config = buildEphemeralProviderConfig(
      ready("opencode-go", {
        driverEnv: { OPENCODE_CONFIG_CONTENT: "{}", XDG_DATA_HOME: "/al/data", "BAD NAME": "x" },
      }),
      "/h",
    );
    expect(config).toMatchObject({ driver: "opencode", displayName: "Desk · OpenCode" });
    const vars = env(config);
    expect(vars.XDG_CONFIG_HOME?.value).toBe("/h/config");
    expect(vars.XDG_DATA_HOME?.value).toBe("/al/data");
    expect(vars.OPENCODE_CONFIG_CONTENT?.sensitive).toBe(true);
    expect(vars["BAD NAME"]).toBeUndefined();
  });

  it("runs Gemini through Antigravity with the proxy secret as its API key", () => {
    const config = buildEphemeralProviderConfig(ready("agy"), "/h");
    expect(config).toMatchObject({
      driver: "antigravity",
      displayName: "Desk · Gemini",
      config: { enabled: true, authMethod: "gemini-api-key", apiKey: "s3cret" },
      environment: [
        { name: "GOOGLE_GEMINI_BASE_URL", value: "http://127.0.0.1:4100", sensitive: false },
      ],
    });
  });

  it("has no instance for an agent T3 cannot run", () => {
    expect(agentLendDriverForAgent("copilot")).toBeUndefined();
    expect(buildEphemeralProviderConfig(ready("copilot"), "/h")).toBeUndefined();
  });
});
