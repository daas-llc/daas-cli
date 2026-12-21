import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command, CommanderError } from "commander";
import { registerCommands } from "./commands/index.js";
import { attachGlobalOptions, getGlobalOptions } from "./utils/cliOptions.js";
import { ExitCode, formatError, getExitCode } from "./utils/errors.js";
import { cleanupTempFiles } from "./utils/fs.js";
import { configureLogger } from "./utils/logger.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

export function getPackageVersion(): string {
  try {
    const pkgPath = resolve(__dirname, "../package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version ?? "0.2.0";
  } catch {
    return "0.2.0";
  }
}

export function createProgram(): Command {
  const program = new Command();

  program
    .name("daas")
    .description("Developer & Business Operations CLI toolkit by DaaS LLC (https://daas.llc)")
    .version(getPackageVersion(), "-V, --version", "Output the CLI version")
    .enablePositionalOptions()
    .option("--json", "Output machine-readable JSON data to stdout", false)
    .option("--log-format <format>", "Log output format: text (default, colored) or json", "text")
    .option("-v, --verbose", "Enable debug logging to stderr", false)
    .option("-q, --quiet", "Suppress non-error logs on stderr", false)
    .option("--dry-run", "Simulate operations without making external changes", false)
    .option("--config <path>", "Path to a custom config JSON file")
    .addHelpText(
      "after",
      `
Examples:
  $ daas sessions sync --dry-run
  $ daas mercury create-invoice --payload invoice.json --dry-run
  $ daas mercury sync-ledger --start 2026-12-01 --end 2026-12-31
  $ daas mercury notify-invoices --dry-run
  $ daas calcom setup-discord-webhook --dry-run
  $ daas gh-secrets-to-bw daas-llc/daas-cli --dry-run
  $ daas --log-format json config path
`,
    );

  registerCommands(program);
  attachGlobalOptions(program);

  program.hook("preAction", (_thisCmd, actionCmd) => {
    const opts = getGlobalOptions(actionCmd);
    configureLogger({
      format: opts.logFormat,
      verbose: opts.verbose,
      quiet: opts.quiet,
      json: opts.json,
    });
  });

  return program;
}

function installSignalHandlers(): void {
  const restoreCursor = (): void => {
    if (process.stderr.isTTY) {
      process.stderr.write("\x1b[?25h");
    }
  };

  const handleSignal = (signal: NodeJS.Signals): void => {
    cleanupTempFiles();
    restoreCursor();
    process.exit(signal === "SIGINT" ? ExitCode.SIGINT : 143);
  };

  process.once("SIGINT", handleSignal);
  process.once("SIGTERM", handleSignal);
}

export async function runCli(argv: string[] = process.argv): Promise<number> {
  installSignalHandlers();

  const program = createProgram();
  program.exitOverride();
  program.configureOutput({
    writeOut: (str) => process.stdout.write(str),
    writeErr: (str) => process.stderr.write(str),
  });

  try {
    await program.parseAsync(argv);
    return process.exitCode !== undefined ? Number(process.exitCode) : ExitCode.SUCCESS;
  } catch (err) {
    cleanupTempFiles();

    if (err instanceof CommanderError) {
      if (err.exitCode === 0) {
        return ExitCode.SUCCESS;
      }
      return err.exitCode === 1 ? ExitCode.USAGE : err.exitCode;
    }

    const opts = getGlobalOptions(program);
    const activeLogger = configureLogger({
      format: opts.logFormat,
      verbose: opts.verbose,
      quiet: opts.quiet,
      json: opts.json,
    });
    activeLogger.error(formatError(err, opts.verbose));
    return getExitCode(err);
  }
}
