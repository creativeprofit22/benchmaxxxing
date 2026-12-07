// Every connector, by name. Adding one: write its file, then add one register line here.
import type { Connector } from "../contract/types.ts";
import { createRegistry } from "../contract/registry.ts";
import { bunProcessRunner } from "../run/process.ts";
import { commandConnector } from "./command.ts";

export const connectors = createRegistry<Connector>("connector");

connectors.register(commandConnector(bunProcessRunner));
