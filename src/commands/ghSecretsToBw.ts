import { Command } from "commander";
import {
  backupGitHubSecretsToBitwarden,
  putOneOffSecretInBitwarden,
  restoreGitHubSecretsFromBitwarden,
} from "../core/ghSecretsToBw.js";
import type { BitwardenStorageMode } from "../types/index.js";
import { getGlobalOptions } from "../utils/cliOptions.js";
import { ValidationError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { writeJson, writeStdout } from "../utils/output.js";

const VALID_STORAGE = new Set<BitwardenStorageMode>(["attachment", "note", "both"]);

function parseStorage(raw: string): BitwardenStorageMode {
  if (!VALID_STORAGE.has(raw as BitwardenStorageMode)) {
    throw new ValidationError(
      `Invalid --storage '${raw}'. Expected one of: attachment, note, both.`,
    );
  }
  return raw as BitwardenStorageMode;
}

interface GhSecretsActionOpts {
  folder: string;
  storage: string;
  put?: string;
  file?: string;
  stdin: boolean;
  notes?: string;
  vars: boolean;
  restore: boolean;
}

async function runPutAction(
  repo: string | undefined,
  opts: GhSecretsActionOpts,
  storage: BitwardenStorageMode,
  globals: ReturnType<typeof getGlobalOptions>,
): Promise<void> {
  const result = await putOneOffSecretInBitwarden({
    repo,
    folder: opts.folder,
    storage,
    name: opts.put as string,
    file: opts.file,
    fromStdin: opts.stdin,
    notes: opts.notes,
    dryRun: globals.dryRun,
  });
  if (globals.json) {
    writeJson(result);
    return;
  }
  if (result.dryRun) {
    logger.info(
      { itemTitle: result.itemTitle, folder: result.folder, filename: result.filename },
      "[DRY-RUN] Would save one-off item in Bitwarden",
    );
    return;
  }
  const verb = result.action === "updated" ? "Updated" : "Created";
  writeStdout(
    `${verb} '${result.itemTitle}' in folder '${result.folder}' (${result.storageUsed}).`,
  );
}

async function runRestoreAction(
  repo: string | undefined,
  opts: GhSecretsActionOpts,
  globals: ReturnType<typeof getGlobalOptions>,
): Promise<void> {
  const result = await restoreGitHubSecretsFromBitwarden({
    repo,
    folder: opts.folder,
    includeVars: opts.vars,
    dryRun: globals.dryRun,
  });
  if (globals.json) {
    writeJson(result);
    return;
  }
  if (result.cancelled) {
    logger.warn("Restore cancelled by user.");
    return;
  }
  const verb = result.dryRun ? "[DRY-RUN] Would restore" : "Restored";
  writeStdout(
    `${verb} ${result.restoredSecrets} secret(s) and ${result.restoredVariables} variable(s) for ${result.repository} (backup ${result.backedUpAt}).`,
  );
}

async function runBackupAction(
  repo: string | undefined,
  opts: GhSecretsActionOpts,
  storage: BitwardenStorageMode,
  globals: ReturnType<typeof getGlobalOptions>,
): Promise<void> {
  const result = await backupGitHubSecretsToBitwarden({
    repo,
    folder: opts.folder,
    storage,
    includeVars: opts.vars,
    dryRun: globals.dryRun,
  });
  if (globals.json) {
    writeJson(result);
    return;
  }
  if (result.dryRun) {
    logger.info(
      {
        repository: result.repository,
        folder: result.folder,
        repoSecrets: result.discovery.repository_secrets.length,
        environments: result.discovery.environments.length,
      },
      "[DRY-RUN] Backup preview ready — no secrets prompted or written",
    );
    return;
  }
  if (result.action === "skipped") {
    logger.warn("No secrets or variables backed up.");
    return;
  }
  const verb = result.action === "updated" ? "Updated" : "Created";
  writeStdout(
    `${verb} '${result.repository}' in folder '${result.folder}' (${result.storageUsed}) with ${result.capturedSecrets} secret(s).`,
  );
}

export function createGhSecretsToBwCommand(): Command {
  return new Command("gh-secrets-to-bw")
    .description(
      "Back up or restore GitHub Actions secrets & variables in Bitwarden (native TypeScript)",
    )
    .argument("[repo]", "GitHub repository in owner/repo format (defaults to current git repo)")
    .option("--folder <name>", "Bitwarden folder name", "GitHub Secrets")
    .option("--storage <mode>", "Storage mode: attachment, note, or both", "attachment")
    .option("--put <name>", "Store a single one-off item titled '<owner>/<repo>/<name>'")
    .option("--file <path>", "Read the --put value from a local file (e.g. an SSH key)")
    .option("--stdin", "Read the --put value from stdin", false)
    .option("--notes <text>", "Optional non-secret metadata for a --put item")
    .option("--no-vars", "Skip GitHub Actions variables")
    .option("--restore", "Restore secrets (and variables) from Bitwarden back into GitHub", false)
    .addHelpText(
      "after",
      `
Examples:
  $ daas gh-secrets-to-bw daas-llc/daas-cli --dry-run
  $ daas gh-secrets-to-bw daas-llc/daas-cli --restore --dry-run
  $ daas gh-secrets-to-bw daas-llc/daas-cli --put PAGES_DEPLOY_KEY --file ~/.ssh/id_ed25519
`,
    )
    .action(async (repo: string | undefined, opts: GhSecretsActionOpts, cmd: Command) => {
      const globals = getGlobalOptions(cmd);
      const storage = parseStorage(opts.storage);

      if (opts.put && opts.restore) {
        throw new ValidationError("Cannot combine --put and --restore.");
      }
      if ((opts.file || opts.stdin || opts.notes) && !opts.put) {
        throw new ValidationError("--file, --stdin, and --notes require --put <name>.");
      }

      if (opts.put) {
        await runPutAction(repo, opts, storage, globals);
        return;
      }
      if (opts.restore) {
        await runRestoreAction(repo, opts, globals);
        return;
      }
      await runBackupAction(repo, opts, storage, globals);
    });
}
