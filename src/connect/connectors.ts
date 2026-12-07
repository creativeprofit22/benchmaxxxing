// Every connector, by name. Adding one: write its file, then add one register line here.
import type { Connector } from "../contract/types.ts";
import { createRegistry } from "../contract/registry.ts";
import { bunProcessRunner } from "../run/process.ts";
import type { AgentConnector } from "./agent.ts";
import { commandConnector } from "./command.ts";
import { fakeAgent } from "./fake-agent.ts";
import { ggcoderConnector } from "./ggcoder.ts";

export const connectors = createRegistry<Connector>("connector");

connectors.register(commandConnector(bunProcessRunner));

// Coding agents for `"kind": "agent"` configs.
export const agentConnectors = createRegistry<AgentConnector>("agent connector");

agentConnectors.register(fakeAgent);
agentConnectors.register(ggcoderConnector());
