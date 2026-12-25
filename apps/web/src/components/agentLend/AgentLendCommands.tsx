import type { AtomCommand, AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { createContext, useContext, type ReactNode } from "react";

import { agentLendEnvironment } from "../../state/agentLend";
import { useAtomCommand } from "../../state/use-atom-command";

type CommandFn<C> =
  C extends AtomCommand<infer W, infer A, infer E>
    ? (value: W) => Promise<AtomCommandResult<A, E>>
    : never;

type Environment = typeof agentLendEnvironment;

/** What the control center can ask agent-lend to do. A seam, so tests can answer for it. */
export interface AgentLendCommands {
  readonly installCli: CommandFn<Environment["installCli"]>;
  readonly init: CommandFn<Environment["init"]>;
  readonly controlDaemon: CommandFn<Environment["controlDaemon"]>;
  readonly createInvite: CommandFn<Environment["createInvite"]>;
  readonly joinPeer: CommandFn<Environment["joinPeer"]>;
  readonly pairBack: CommandFn<Environment["pairBack"]>;
  readonly updatePeerTrust: CommandFn<Environment["updatePeerTrust"]>;
  readonly removePeer: CommandFn<Environment["removePeer"]>;
  readonly revokeLease: CommandFn<Environment["revokeLease"]>;
  readonly releaseLease: CommandFn<Environment["releaseLease"]>;
  readonly updateConfig: CommandFn<Environment["updateConfig"]>;
  readonly answerApproval: CommandFn<Environment["answerApproval"]>;
  /** Reads the overview again, however fresh it is. */
  readonly refresh: () => void;
}

const AgentLendCommandsContext = createContext<AgentLendCommands | null>(null);

export function AgentLendCommandsProvider({
  commands,
  children,
}: {
  readonly commands: AgentLendCommands;
  readonly children: ReactNode;
}) {
  return <AgentLendCommandsContext value={commands}>{children}</AgentLendCommandsContext>;
}

export function useAgentLendCommands(): AgentLendCommands {
  const commands = useContext(AgentLendCommandsContext);
  if (commands === null) {
    throw new Error("useAgentLendCommands needs an AgentLendCommandsProvider.");
  }
  return commands;
}

const QUIET = { reportFailure: false } as const;

/** The real commands, each reporting its own failures through the caller's toast. */
export function useAgentLendAtomCommands(refresh: () => void): AgentLendCommands {
  return {
    installCli: useAtomCommand(agentLendEnvironment.installCli, QUIET),
    init: useAtomCommand(agentLendEnvironment.init, QUIET),
    controlDaemon: useAtomCommand(agentLendEnvironment.controlDaemon, QUIET),
    createInvite: useAtomCommand(agentLendEnvironment.createInvite, QUIET),
    joinPeer: useAtomCommand(agentLendEnvironment.joinPeer, QUIET),
    pairBack: useAtomCommand(agentLendEnvironment.pairBack, QUIET),
    updatePeerTrust: useAtomCommand(agentLendEnvironment.updatePeerTrust, QUIET),
    removePeer: useAtomCommand(agentLendEnvironment.removePeer, QUIET),
    revokeLease: useAtomCommand(agentLendEnvironment.revokeLease, QUIET),
    releaseLease: useAtomCommand(agentLendEnvironment.releaseLease, QUIET),
    updateConfig: useAtomCommand(agentLendEnvironment.updateConfig, QUIET),
    answerApproval: useAtomCommand(agentLendEnvironment.answerApproval, QUIET),
    refresh,
  };
}
