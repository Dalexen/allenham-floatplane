import type { Server } from "http";
import type { Engine, UserError } from "../Engine";
import type { config } from "../lib/config";

export function startWeb(engine: Engine, options: { config: typeof config; version: string; UserError: typeof UserError }): Server;
