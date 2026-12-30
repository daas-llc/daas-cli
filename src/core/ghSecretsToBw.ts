import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import type {
  BitwardenFolder,
  BitwardenItem,
  BitwardenStorageMode,
  GhSecretsBackupOptions,
  GhSecretsPutOptions,
  GhSecretsRestoreOptions,
  RepoDiscovery,
  SecretMeta,
  SecretsBackupPayload,
} from "../types/index.js";
import { CliError, ValidationError } from "../utils/errors.js";
import {
  type BinaryRunner,
  type ExecOptions,
  type ExecResult,
  runBinaryAsync,
} from "../utils/exec.js";
import { parseJsonRecords } from "../utils/jsonStream.js";
import { logger } from "../utils/logger.js";
import { promptConfirm, promptHidden, readAllStdin } from "../utils/prompt.js";

// ---------------------------------------------------------------------------
// Pure Helpers (100% unit-testable)
// ---------------------------------------------------------------------------

function trimSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "/") start += 1;
  while (end > start && value[end - 1] === "/") end -= 1;
  return value.slice(start, end);
}

function trimTrailingNewlines(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "\n") end -= 1;
  return value.slice(0, end);
}

export function parseRepoArg(explicitRepo: string): string {
  const parts = trimSlashes(explicitRepo.trim()).split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new ValidationError(`Invalid repository '${explicitRepo}'. Expected format: owner/repo`);
  }
  return `${parts[0]}/${parts[1]}`;
}

export function parsePaginatedEnvironments(rawJson: string): string[] {
  const envs = new Set<string>();
  for (const obj of parseJsonRecords(rawJson)) {
    const list = obj.environments;
    if (!Array.isArray(list)) continue;
    for (const env of list) {
      if (
        env &&
        typeof env === "object" &&
        "name" in env &&
        typeof env.name === "string" &&
        env.name
      ) {
        envs.add(env.name);
      }
    }
  }
  return Array.from(envs).sort((a, b) => a.localeCompare(b));
}

export function backupFilename(repo: string): string {
  return `${repo.replaceAll("/", "__")}.secrets.json`;
}

export function bwEncode(obj: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
}

export function sanitizeItemName(name: string): string {
  const cleaned = trimSlashes(name.trim());
  if (!cleaned) {
    throw new ValidationError("Item name for --put cannot be empty.");
  }
  return cleaned;
}

export function attachmentFilenameForPut(repo: string, name: string, filePath?: string): string {
  if (filePath) return basename(filePath);
  const safe = `${repo}__${name}`.replaceAll("/", "__");
  return `${safe}.txt`;
}

function isoTimestampUtc(date: Date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function buildBackupPayload(
  discovery: RepoDiscovery,
  repoSecretValues: Record<string, string>,
  envSecretValues: Record<string, Record<string, string>>,
  timestamp?: string,
): SecretsBackupPayload {
  return {
    schema_version: 1,
    repository: discovery.repository,
    backed_up_at: timestamp ?? isoTimestampUtc(),
    repository_secrets: repoSecretValues,
    environment_secrets: envSecretValues,
    repository_variables: discovery.repository_variables,
    environment_variables: discovery.environment_variables,
  };
}

export function buildSummaryNotes(payload: SecretsBackupPayload, filename: string): string {
  const lines = [
    `GitHub Actions secrets backup for ${payload.repository}`,
    `Backed up at: ${payload.backed_up_at}`,
    `Attachment: ${filename}`,
  ];
  const repoKeys = Object.keys(payload.repository_secrets).sort();
  if (repoKeys.length > 0) {
    lines.push(`Repository secrets: ${repoKeys.join(", ")}`);
  }
  for (const [envName, secrets] of Object.entries(payload.environment_secrets).sort()) {
    lines.push(`Environment '${envName}' secrets: ${Object.keys(secrets).sort().join(", ")}`);
  }
  const varKeys = Object.keys(payload.repository_variables).sort();
  if (varKeys.length > 0) {
    lines.push(`Repository variables: ${varKeys.join(", ")}`);
  }
  for (const [envName, varsMap] of Object.entries(payload.environment_variables).sort()) {
    lines.push(`Environment '${envName}' variables: ${Object.keys(varsMap).sort().join(", ")}`);
  }
  return lines.join("\n");
}

export function formatPutNote(
  repo: string,
  name: string,
  value: string | null,
  metadata?: string,
  opts: { attachmentName?: string; timestamp?: string } = {},
): string {
  const header = [
    `Repository: ${repo}`,
    `Item: ${name}`,
    `Saved at: ${opts.timestamp ?? isoTimestampUtc()}`,
  ];
  if (opts.attachmentName) {
    header.push(`Attachment: ${opts.attachmentName}`);
  }
  if (metadata?.trim()) {
    header.push(metadata.trim());
  }
  if (value === null) {
    return header.join("\n");
  }
  return `${header.join("\n")}\n\n${trimTrailingNewlines(value)}\n`;
}

function expandHome(rawPath: string): string {
  if (rawPath.startsWith("~/")) {
    return join(homedir(), rawPath.slice(2));
  }
  return rawPath;
}

function withSecureTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return fn(dir).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

function countSecrets(discovery: RepoDiscovery): number {
  const envCount = Object.values(discovery.environment_secrets).reduce(
    (sum, items) => sum + items.length,
    0,
  );
  return discovery.repository_secrets.length + envCount;
}

function countPayloadSecrets(payload: SecretsBackupPayload): number {
  const envCount = Object.values(payload.environment_secrets).reduce(
    (sum, map) => sum + Object.keys(map).length,
    0,
  );
  return Object.keys(payload.repository_secrets).length + envCount;
}

function hasAnyVariables(discovery: {
  repository_variables: Record<string, string>;
  environment_variables: Record<string, Record<string, string>>;
}): boolean {
  return (
    Object.keys(discovery.repository_variables).length > 0 ||
    Object.keys(discovery.environment_variables).length > 0
  );
}

// ---------------------------------------------------------------------------
// Dependency-Injectable Command Client
// ---------------------------------------------------------------------------

export interface GhSecretsDeps {
  runner?: BinaryRunner;
  promptSecret?: (label: string) => Promise<string>;
  confirm?: (label: string) => Promise<boolean>;
  readStdin?: () => Promise<string>;
  env?: NodeJS.ProcessEnv;
}

function resolveDeps(deps: GhSecretsDeps = {}) {
  const runner = deps.runner ?? runBinaryAsync;
  const env = deps.env ?? process.env;

  async function exec(
    binary: string,
    args: readonly string[],
    opts: ExecOptions & { allowFailure?: boolean } = {},
  ): Promise<ExecResult> {
    const res = await runner(binary, args, {
      timeoutMs: opts.timeoutMs ?? 60_000,
      env: opts.env ?? env,
      input: opts.input,
      inheritStdio: opts.inheritStdio,
    });
    if (res.error && !opts.allowFailure) {
      throw new CliError(`Failed to run '${binary}': ${res.error.message}`, {
        hint: `Ensure '${binary}' is installed and on your PATH.`,
        cause: res.error,
      });
    }
    if (res.status !== 0 && !opts.allowFailure) {
      const detail = (res.stderr || res.stdout || "").trim();
      throw new CliError(`Command failed (${binary} ${args.slice(0, 2).join(" ")}): ${detail}`);
    }
    return res;
  }

  return {
    exec,
    env,
    promptSecret: deps.promptSecret ?? promptHidden,
    confirm: deps.confirm ?? promptConfirm,
    readStdin: deps.readStdin ?? readAllStdin,
  };
}

type ResolvedDeps = ReturnType<typeof resolveDeps>;

async function resolveRepo(explicitRepo: string | undefined, deps: ResolvedDeps): Promise<string> {
  if (explicitRepo) return parseRepoArg(explicitRepo);
  const res = await deps.exec("gh", ["repo", "view", "--json", "nameWithOwner"]);
  const data = JSON.parse(res.stdout) as { nameWithOwner?: string };
  if (!data.nameWithOwner) {
    throw new CliError("Could not detect repository. Pass owner/repo explicitly.");
  }
  return data.nameWithOwner;
}

async function listSecretNames(
  repo: string,
  deps: ResolvedDeps,
  envName?: string,
): Promise<SecretMeta[]> {
  const args = ["secret", "list", "--repo", repo, "--json", "name,updatedAt"];
  if (envName) args.push("--env", envName);
  const res = await deps.exec("gh", args);
  const items = JSON.parse(res.stdout || "[]") as SecretMeta[];
  return [...items].sort((a, b) => a.name.localeCompare(b.name));
}

async function listEnvironments(repo: string, deps: ResolvedDeps): Promise<string[]> {
  const res = await deps.exec("gh", ["api", `repos/${repo}/environments`, "--paginate"]);
  return parsePaginatedEnvironments(res.stdout);
}

async function listVariables(
  repo: string,
  deps: ResolvedDeps,
  envName?: string,
): Promise<Record<string, string>> {
  const args = ["variable", "list", "--repo", repo, "--json", "name,value"];
  if (envName) args.push("--env", envName);
  const res = await deps.exec("gh", args, { allowFailure: true });
  if (res.status !== 0) return {};
  const items = JSON.parse(res.stdout || "[]") as Array<{ name: string; value: string }>;
  const out: Record<string, string> = {};
  for (const item of [...items].sort((a, b) => a.name.localeCompare(b.name))) {
    out[item.name] = item.value;
  }
  return out;
}

async function discoverRepoConfig(
  repo: string,
  includeVars: boolean,
  deps: ResolvedDeps,
): Promise<RepoDiscovery> {
  const repoSecrets = await listSecretNames(repo, deps);
  const envNames = await listEnvironments(repo, deps);
  const envSecrets: Record<string, SecretMeta[]> = {};
  for (const envName of envNames) {
    const secrets = await listSecretNames(repo, deps, envName);
    if (secrets.length > 0) envSecrets[envName] = secrets;
  }

  const repoVars: Record<string, string> = {};
  const envVars: Record<string, Record<string, string>> = {};
  if (includeVars) {
    Object.assign(repoVars, await listVariables(repo, deps));
    for (const envName of envNames) {
      const varsMap = await listVariables(repo, deps, envName);
      if (Object.keys(varsMap).length > 0) envVars[envName] = varsMap;
    }
  }

  return {
    repository: repo,
    environments: envNames,
    repository_secrets: repoSecrets,
    environment_secrets: envSecrets,
    repository_variables: repoVars,
    environment_variables: envVars,
  };
}

function buildBwEnv(baseEnv: NodeJS.ProcessEnv, sessionKey?: string): NodeJS.ProcessEnv {
  return sessionKey ? { ...baseEnv, BW_SESSION: sessionKey } : { ...baseEnv };
}

async function ensureBwSession(
  deps: ResolvedDeps,
): Promise<{ sessionKey: string; unlockedHere: boolean }> {
  const existing = deps.env.BW_SESSION?.trim();
  if (existing) {
    const check = await deps.exec("bw", ["status"], { env: buildBwEnv(deps.env, existing) });
    const parsed = JSON.parse(check.stdout) as { status?: string };
    if (parsed.status === "unlocked") {
      return { sessionKey: existing, unlockedHere: false };
    }
  }

  const statusRes = await deps.exec("bw", ["status"]);
  const status = (JSON.parse(statusRes.stdout) as { status?: string }).status;
  if (status === "unauthenticated") {
    throw new CliError("Bitwarden CLI is not logged in.", { hint: "Run `bw login` first." });
  }
  if (status === "unlocked") {
    throw new CliError("Bitwarden reports unlocked, but BW_SESSION is not set in this shell.", {
      hint: "Export BW_SESSION or run `bw lock` first.",
    });
  }

  logger.info("Unlocking Bitwarden vault...");
  const unlock = await deps.exec("bw", ["unlock", "--raw"], {
    timeoutMs: 5 * 60_000,
    allowFailure: true,
  });
  const key = unlock.stdout.trim();
  if (unlock.status !== 0 || !key) {
    throw new CliError("Failed to unlock Bitwarden vault.");
  }
  return { sessionKey: key, unlockedHere: true };
}

async function ensureBwFolder(
  folderName: string,
  bwEnv: NodeJS.ProcessEnv,
  deps: ResolvedDeps,
): Promise<string> {
  const res = await deps.exec("bw", ["list", "folders", "--search", folderName], { env: bwEnv });
  const folders = JSON.parse(res.stdout || "[]") as BitwardenFolder[];
  const existing = folders.find((f) => f.name === folderName);
  if (existing) return existing.id;

  logger.info(`Creating Bitwarden folder '${folderName}'`);
  const created = await deps.exec("bw", ["create", "folder"], {
    env: bwEnv,
    input: bwEncode({ name: folderName }),
  });
  return (JSON.parse(created.stdout) as BitwardenFolder).id;
}

async function findExistingItem(
  title: string,
  folderId: string,
  bwEnv: NodeJS.ProcessEnv,
  deps: ResolvedDeps,
): Promise<BitwardenItem | null> {
  const res = await deps.exec("bw", ["list", "items", "--search", title, "--folderid", folderId], {
    env: bwEnv,
  });
  const items = JSON.parse(res.stdout || "[]") as BitwardenItem[];
  return items.find((item) => item.name === title && item.type === 2) ?? null;
}

async function upsertSecureNote(
  title: string,
  folderId: string,
  notes: string,
  bwEnv: NodeJS.ProcessEnv,
  existing: BitwardenItem | null,
  deps: ResolvedDeps,
): Promise<BitwardenItem> {
  const itemBody = existing
    ? {
        ...existing,
        name: title,
        folderId,
        notes,
        type: 2,
        secureNote: { type: 0 },
      }
    : {
        organizationId: null,
        collectionIds: null,
        folderId,
        type: 2,
        name: title,
        notes,
        favorite: false,
        secureNote: { type: 0 },
      };

  const args = existing ? ["edit", "item", existing.id] : ["create", "item"];
  const res = await deps.exec("bw", args, {
    env: bwEnv,
    input: bwEncode(itemBody),
  });
  return JSON.parse(res.stdout) as BitwardenItem;
}

async function uploadAttachmentAndReplaceOld(
  item: BitwardenItem,
  filename: string,
  content: string,
  bwEnv: NodeJS.ProcessEnv,
  deps: ResolvedDeps,
): Promise<void> {
  const oldIds = (item.attachments ?? [])
    .filter((att) => att.fileName === filename && att.id)
    .map((att) => att.id as string);

  await withSecureTempDir("gh-bw-", async (dir) => {
    const filePath = join(dir, filename);
    writeFileSync(filePath, content, "utf8");
    chmodSync(filePath, 0o600);

    await deps.exec("bw", ["create", "attachment", "--file", filePath, "--itemid", item.id], {
      env: bwEnv,
    });
  });

  // Delete older matching attachments only after the new upload succeeds.
  for (const oldId of oldIds) {
    await deps.exec("bw", ["delete", "attachment", oldId, "--itemid", item.id], {
      env: bwEnv,
      allowFailure: true,
    });
  }
}

async function saveWithAttachmentFallback(params: {
  title: string;
  folderId: string;
  filename: string;
  content: string;
  noteWithValue: string;
  summaryNote: string;
  storage: BitwardenStorageMode;
  existing: BitwardenItem | null;
  bwEnv: NodeJS.ProcessEnv;
  deps: ResolvedDeps;
}): Promise<BitwardenStorageMode> {
  const initialNotes =
    params.storage === "note" || params.storage === "both"
      ? params.noteWithValue
      : params.summaryNote;
  const item = await upsertSecureNote(
    params.title,
    params.folderId,
    initialNotes,
    params.bwEnv,
    params.existing,
    params.deps,
  );

  if (params.storage === "note") {
    return "note";
  }

  try {
    await uploadAttachmentAndReplaceOld(
      item,
      params.filename,
      params.content,
      params.bwEnv,
      params.deps,
    );
    return params.storage;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(`Attachment upload failed (${msg}); falling back to Secure Note body.`);
    await upsertSecureNote(
      params.title,
      params.folderId,
      params.noteWithValue,
      params.bwEnv,
      item,
      params.deps,
    );
    return "note";
  }
}

async function readPayloadFromBitwarden(
  repo: string,
  folderName: string,
  bwEnv: NodeJS.ProcessEnv,
  deps: ResolvedDeps,
): Promise<SecretsBackupPayload> {
  const folderRes = await deps.exec("bw", ["list", "folders", "--search", folderName], {
    env: bwEnv,
  });
  const folders = JSON.parse(folderRes.stdout || "[]") as BitwardenFolder[];
  const folder = folders.find((f) => f.name === folderName);
  if (!folder) {
    throw new CliError(`Bitwarden folder '${folderName}' not found.`);
  }

  const item = await findExistingItem(repo, folder.id, bwEnv, deps);
  if (!item) {
    throw new CliError(`Secure Note '${repo}' not found in folder '${folderName}'.`);
  }

  const filename = backupFilename(repo);
  const matching = (item.attachments ?? []).filter((att) => att.fileName === filename && att.id);
  const latestAtt = matching.at(-1);
  if (latestAtt?.id) {
    return withSecureTempDir("gh-bw-restore-", async (dir) => {
      const outPath = join(dir, filename);
      await deps.exec(
        "bw",
        ["get", "attachment", latestAtt.id as string, "--itemid", item.id, "--output", outPath],
        { env: bwEnv },
      );
      return JSON.parse(readFileSync(outPath, "utf8")) as SecretsBackupPayload;
    });
  }

  const notes = (item.notes ?? "").trim();
  if (notes.startsWith("{")) {
    return JSON.parse(notes) as SecretsBackupPayload;
  }

  throw new CliError(`No JSON attachment ('${filename}') or JSON note body found on '${repo}'.`);
}

// ---------------------------------------------------------------------------
// Public Workflows
// ---------------------------------------------------------------------------

export interface BackupResult {
  dryRun: boolean;
  repository: string;
  folder: string;
  storageRequested: BitwardenStorageMode;
  storageUsed?: BitwardenStorageMode;
  filename: string;
  discovery: RepoDiscovery;
  capturedSecrets: number;
  action?: "created" | "updated" | "skipped";
}

async function promptDiscoveredSecrets(
  discovery: RepoDiscovery,
  deps: ResolvedDeps,
): Promise<{
  repoSecretValues: Record<string, string>;
  envSecretValues: Record<string, Record<string, string>>;
}> {
  const repoSecretValues: Record<string, string> = {};
  for (const item of discovery.repository_secrets) {
    const val = await deps.promptSecret(`  ${item.name} (leave blank to skip): `);
    if (val) repoSecretValues[item.name] = val;
  }
  const envSecretValues: Record<string, Record<string, string>> = {};
  for (const [envName, items] of Object.entries(discovery.environment_secrets)) {
    const map: Record<string, string> = {};
    for (const item of items) {
      const val = await deps.promptSecret(`  ${envName}/${item.name} (leave blank to skip): `);
      if (val) map[item.name] = val;
    }
    if (Object.keys(map).length > 0) envSecretValues[envName] = map;
  }
  return { repoSecretValues, envSecretValues };
}

async function applyRestoredEntries(
  repo: string,
  payload: ReturnType<typeof buildBackupPayload>,
  includeVars: boolean,
  deps: ResolvedDeps,
): Promise<void> {
  for (const [name, value] of Object.entries(payload.repository_secrets ?? {})) {
    await deps.exec("gh", ["secret", "set", name, "--repo", repo], { input: value });
    logger.info(`Restored repo secret '${name}'`);
  }
  for (const [envName, secrets] of Object.entries(payload.environment_secrets ?? {})) {
    for (const [name, value] of Object.entries(secrets)) {
      await deps.exec("gh", ["secret", "set", name, "--repo", repo, "--env", envName], {
        input: value,
      });
      logger.info(`Restored ${envName} secret '${name}'`);
    }
  }
  if (!includeVars) return;
  for (const [name, value] of Object.entries(payload.repository_variables ?? {})) {
    await deps.exec("gh", ["variable", "set", name, "--repo", repo, "--body", String(value)]);
    logger.info(`Restored repo variable '${name}'`);
  }
  for (const [envName, vars] of Object.entries(payload.environment_variables ?? {})) {
    for (const [name, value] of Object.entries(vars)) {
      await deps.exec("gh", [
        "variable",
        "set",
        name,
        "--repo",
        repo,
        "--env",
        envName,
        "--body",
        String(value),
      ]);
      logger.info(`Restored ${envName} variable '${name}'`);
    }
  }
}

async function readPutSecretValue(
  opts: GhSecretsPutOptions,
  resolvedFile: string | undefined,
  itemTitle: string,
  deps: ResolvedDeps,
): Promise<string> {
  if (opts.file && opts.fromStdin) {
    throw new ValidationError("Use either --file or --stdin, not both.");
  }
  if (resolvedFile) {
    if (!existsSync(resolvedFile)) throw new ValidationError(`File not found: ${resolvedFile}`);
    return readFileSync(resolvedFile, "utf8");
  }
  if (opts.fromStdin) {
    const value = await deps.readStdin();
    if (!value) throw new ValidationError("No input received on stdin.");
    return value;
  }
  const value = await deps.promptSecret(`Value for ${itemTitle} (input is hidden): `);
  if (!value) throw new ValidationError("Empty value provided. Nothing saved.");
  return value;
}

export async function backupGitHubSecretsToBitwarden(
  opts: GhSecretsBackupOptions,
  rawDeps: GhSecretsDeps = {},
): Promise<BackupResult> {
  const deps = resolveDeps(rawDeps);
  const repo = await resolveRepo(opts.repo, deps);
  const discovery = await discoverRepoConfig(repo, opts.includeVars, deps);
  const filename = backupFilename(repo);

  if (opts.dryRun) {
    return {
      dryRun: true,
      repository: repo,
      folder: opts.folder,
      storageRequested: opts.storage,
      filename,
      discovery,
      capturedSecrets: 0,
    };
  }

  if (countSecrets(discovery) === 0 && !hasAnyVariables(discovery)) {
    return {
      dryRun: false,
      repository: repo,
      folder: opts.folder,
      storageRequested: opts.storage,
      filename,
      discovery,
      capturedSecrets: 0,
      action: "skipped",
    };
  }

  const { repoSecretValues, envSecretValues } = await promptDiscoveredSecrets(discovery, deps);

  const payload = buildBackupPayload(discovery, repoSecretValues, envSecretValues);
  const capturedSecrets = countPayloadSecrets(payload);
  if (capturedSecrets === 0 && !hasAnyVariables(payload)) {
    return {
      dryRun: false,
      repository: repo,
      folder: opts.folder,
      storageRequested: opts.storage,
      filename,
      discovery,
      capturedSecrets: 0,
      action: "skipped",
    };
  }

  const jsonText = `${JSON.stringify(payload, null, 2)}\n`;
  const { sessionKey, unlockedHere } = await ensureBwSession(deps);
  const bwEnv = buildBwEnv(deps.env, sessionKey);

  logger.info("Syncing Bitwarden vault");
  await deps.exec("bw", ["sync"], { env: bwEnv });
  const folderId = await ensureBwFolder(opts.folder, bwEnv, deps);
  const existing = await findExistingItem(repo, folderId, bwEnv, deps);

  const storageUsed = await saveWithAttachmentFallback({
    title: repo,
    folderId,
    filename,
    content: jsonText,
    noteWithValue: jsonText,
    summaryNote: buildSummaryNotes(payload, filename),
    storage: opts.storage,
    existing,
    bwEnv,
    deps,
  });

  if (unlockedHere) {
    logger.info("Tip: run 'bw lock' when finished working with your vault.");
  }

  return {
    dryRun: false,
    repository: repo,
    folder: opts.folder,
    storageRequested: opts.storage,
    storageUsed,
    filename,
    discovery,
    capturedSecrets,
    action: existing ? "updated" : "created",
  };
}

export interface RestoreResult {
  dryRun: boolean;
  repository: string;
  folder: string;
  backedUpAt: string;
  restoredSecrets: number;
  restoredVariables: number;
  cancelled?: boolean;
}

export async function restoreGitHubSecretsFromBitwarden(
  opts: GhSecretsRestoreOptions,
  rawDeps: GhSecretsDeps = {},
): Promise<RestoreResult> {
  const deps = resolveDeps(rawDeps);
  const repo = await resolveRepo(opts.repo, deps);
  const { sessionKey, unlockedHere } = await ensureBwSession(deps);
  const bwEnv = buildBwEnv(deps.env, sessionKey);

  logger.info("Syncing Bitwarden vault");
  await deps.exec("bw", ["sync"], { env: bwEnv });
  const payload = await readPayloadFromBitwarden(repo, opts.folder, bwEnv, deps);

  const secretCount = countPayloadSecrets(payload);
  const envVarCount = Object.values(payload.environment_variables ?? {}).reduce(
    (sum, map) => sum + Object.keys(map).length,
    0,
  );
  const varCount = opts.includeVars
    ? Object.keys(payload.repository_variables ?? {}).length + envVarCount
    : 0;

  if (opts.dryRun) {
    return {
      dryRun: true,
      repository: repo,
      folder: opts.folder,
      backedUpAt: payload.backed_up_at,
      restoredSecrets: secretCount,
      restoredVariables: varCount,
    };
  }

  const confirmed = await deps.confirm(
    `Restore ${secretCount} secret(s) and ${varCount} variable(s) into GitHub repo '${repo}'? [y/N]: `,
  );
  if (!confirmed) {
    return {
      dryRun: false,
      repository: repo,
      folder: opts.folder,
      backedUpAt: payload.backed_up_at,
      restoredSecrets: 0,
      restoredVariables: 0,
      cancelled: true,
    };
  }

  await applyRestoredEntries(repo, payload, opts.includeVars, deps);

  if (unlockedHere) {
    logger.info("Tip: run 'bw lock' when finished working with your vault.");
  }

  return {
    dryRun: false,
    repository: repo,
    folder: opts.folder,
    backedUpAt: payload.backed_up_at,
    restoredSecrets: secretCount,
    restoredVariables: varCount,
  };
}

export interface PutOneOffResult {
  dryRun: boolean;
  repository: string;
  folder: string;
  itemTitle: string;
  filename: string;
  storageUsed?: BitwardenStorageMode;
  action?: "created" | "updated";
}

export async function putOneOffSecretInBitwarden(
  opts: GhSecretsPutOptions,
  rawDeps: GhSecretsDeps = {},
): Promise<PutOneOffResult> {
  const deps = resolveDeps(rawDeps);
  const repo = await resolveRepo(opts.repo, deps);
  const name = sanitizeItemName(opts.name);
  const itemTitle = `${repo}/${name}`;
  const resolvedFile = opts.file ? expandHome(opts.file) : undefined;
  const filename = attachmentFilenameForPut(repo, name, resolvedFile);

  if (opts.dryRun) {
    return {
      dryRun: true,
      repository: repo,
      folder: opts.folder,
      itemTitle,
      filename,
    };
  }

  const value = await readPutSecretValue(opts, resolvedFile, itemTitle, deps);

  const { sessionKey, unlockedHere } = await ensureBwSession(deps);
  const bwEnv = buildBwEnv(deps.env, sessionKey);

  logger.info("Syncing Bitwarden vault");
  await deps.exec("bw", ["sync"], { env: bwEnv });
  const folderId = await ensureBwFolder(opts.folder, bwEnv, deps);
  const existing = await findExistingItem(itemTitle, folderId, bwEnv, deps);

  const storageUsed = await saveWithAttachmentFallback({
    title: itemTitle,
    folderId,
    filename,
    content: value,
    noteWithValue: formatPutNote(repo, name, value, opts.notes, {
      attachmentName: opts.storage === "both" ? filename : undefined,
    }),
    summaryNote: formatPutNote(repo, name, null, opts.notes, { attachmentName: filename }),
    storage: opts.storage,
    existing,
    bwEnv,
    deps,
  });

  if (unlockedHere) {
    logger.info("Tip: run 'bw lock' when finished working with your vault.");
  }

  return {
    dryRun: false,
    repository: repo,
    folder: opts.folder,
    itemTitle,
    filename,
    storageUsed,
    action: existing ? "updated" : "created",
  };
}
