import type { Command } from "commander";
import { createCalcomCommand } from "./calcom.js";
import { createConfigCommand } from "./config.js";
import { createGhSecretsToBwCommand } from "./ghSecretsToBw.js";
import { createMercuryCommand } from "./mercury.js";
import { createSessionsCommand } from "./sessions.js";

/**
 * Register all top-level subcommands on the root Commander program.
 */
export function registerCommands(program: Command): void {
  program.addCommand(createSessionsCommand());
  program.addCommand(createMercuryCommand());
  program.addCommand(createCalcomCommand());
  program.addCommand(createGhSecretsToBwCommand());
  program.addCommand(createConfigCommand());
}
