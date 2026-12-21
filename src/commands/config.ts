import { existsSync } from "node:fs";
import { Command } from "commander";
import { getGlobalOptions } from "../utils/cliOptions.js";
import {
  getDefaultStatePath,
  getGlobalConfigPath,
  loadConfig,
  saveConfig,
} from "../utils/config.js";
import { ValidationError } from "../utils/errors.js";
import { redactValue } from "../utils/logger.js";
import { writeJson, writeStdout } from "../utils/output.js";

export function createConfigCommand(): Command {
  const cfg = new Command("config")
    .description("Inspect or initialize daas-cli configuration")
    .addHelpText(
      "after",
      `
Precedence (highest to lowest):
  1. CLI flags
  2. Environment variables (DAAS_*)
  3. Local project config (.daasrc.json or daas.config.json)
  4. User global config (~/.config/daas-cli/config.json)
  5. Built-in defaults

Examples:
  $ daas config path
  $ daas config show --json
  $ daas config init
`,
    );

  cfg
    .command("path")
    .description("Show resolved config and session ledger paths")
    .action((_opts: unknown, cmd: Command) => {
      const globals = getGlobalOptions(cmd);
      const resolved = loadConfig({ customConfigPath: globals.config });
      const info = {
        globalConfigPath: resolved.sources.globalPath,
        localConfigPath: resolved.sources.localPath ?? null,
        customConfigPath: resolved.sources.customPath ?? null,
        statePath: resolved.config.sessions.statePath ?? getDefaultStatePath(),
        envKeysUsed: resolved.sources.envKeysUsed,
      };
      if (globals.json) {
        writeJson(info);
        return;
      }
      writeStdout(`Global config: ${info.globalConfigPath}`);
      writeStdout(`Local config:  ${info.localConfigPath ?? "(none)"}`);
      writeStdout(`Custom config: ${info.customConfigPath ?? "(none)"}`);
      writeStdout(`Session ledger:${info.statePath}`);
      writeStdout(
        `Env overrides: ${info.envKeysUsed.length > 0 ? info.envKeysUsed.join(", ") : "(none)"}`,
      );
    });

  cfg
    .command("show")
    .description("Display merged effective configuration (redacted)")
    .action((_opts: unknown, cmd: Command) => {
      const globals = getGlobalOptions(cmd);
      const resolved = loadConfig({ customConfigPath: globals.config });
      const safe = redactValue({
        config: resolved.config,
        sources: resolved.sources,
      });
      if (globals.json) {
        writeJson(safe);
        return;
      }
      writeStdout(JSON.stringify(safe, null, 2));
    });

  cfg
    .command("init")
    .description("Write a default config file atomically with 0600 permissions")
    .option("--force", "Overwrite existing config file", false)
    .action((opts: { force: boolean }, cmd: Command) => {
      const globals = getGlobalOptions(cmd);
      const target = globals.config ?? getGlobalConfigPath();
      if (existsSync(target) && !opts.force) {
        throw new ValidationError(
          `Config file already exists at '${target}'.`,
          "Pass --force to overwrite it.",
        );
      }
      const defaults = loadConfig({ env: {} }).config;
      if (globals.dryRun) {
        if (globals.json) {
          writeJson({ dryRun: true, path: target, config: defaults });
        } else {
          writeStdout(`[DRY-RUN] Would write default config to ${target} (mode 0600)`);
        }
        return;
      }
      saveConfig(target, defaults);
      if (globals.json) {
        writeJson({ path: target, initialized: true });
      } else {
        writeStdout(`Initialized config at ${target} (mode 0600).`);
      }
    });

  return cfg;
}
