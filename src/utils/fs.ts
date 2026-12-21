import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { ValidationError } from "./errors.js";

const tempFilesToClean = new Set<string>();

/**
 * Resolve a user-supplied path and ensure it stays within `allowedBaseDir`.
 * Guards against `..` traversal and symlink escapes when the target (or parent) exists.
 */
export function resolveSafePath(userPath: string, allowedBaseDir: string): string {
  const baseResolved = resolve(allowedBaseDir);
  const candidate = isAbsolute(userPath) ? resolve(userPath) : resolve(baseResolved, userPath);

  const rel = relative(baseResolved, candidate);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new ValidationError(
      `Path '${userPath}' escapes allowed directory '${baseResolved}'.`,
      "Supply a path inside the allowed base directory.",
    );
  }

  // Symlink guard on existing target
  if (existsSync(candidate)) {
    const stat = lstatSync(candidate);
    if (stat.isSymbolicLink()) {
      throw new ValidationError(
        `Refusing to operate on symbolic link '${candidate}'.`,
        "Use a regular file path instead of a symlink.",
      );
    }
    const realBase = existsSync(baseResolved) ? realpathSync(baseResolved) : baseResolved;
    const realCandidate = realpathSync(candidate);
    if (realCandidate !== realBase && !realCandidate.startsWith(`${realBase}${sep}`)) {
      throw new ValidationError(
        `Resolved path '${realCandidate}' escapes allowed directory '${realBase}'.`,
      );
    }
  } else {
    // Verify deepest existing ancestor doesn't escape via symlink
    const parent = dirname(candidate);
    if (existsSync(parent) && existsSync(baseResolved)) {
      const realBase = realpathSync(baseResolved);
      const realParent = realpathSync(parent);
      if (realParent !== realBase && !realParent.startsWith(`${realBase}${sep}`)) {
        throw new ValidationError(
          `Parent directory '${realParent}' escapes allowed directory '${realBase}'.`,
        );
      }
    }
  }

  return candidate;
}

/**
 * Ensure a path is not a symlink before sensitive reads/writes.
 */
export function assertNotSymlink(filePath: string): void {
  if (existsSync(filePath) && lstatSync(filePath).isSymbolicLink()) {
    throw new ValidationError(
      `Refusing to access symbolic link '${filePath}'.`,
      "Point to a regular file path instead.",
    );
  }
}

/**
 * Atomically write file content via a sibling temp file + rename, enforcing
 * restrictive permissions (default 0o600) and cleaning up temp files on error.
 */
export function writeFileAtomic(
  targetPath: string,
  content: string,
  options: { fileMode?: number; dirMode?: number } = {},
): void {
  const fileMode = options.fileMode ?? 0o600;
  const dirMode = options.dirMode ?? 0o700;
  const resolved = resolve(targetPath);

  assertNotSymlink(resolved);

  const dir = dirname(resolved);
  mkdirSync(dir, { recursive: true, mode: dirMode });

  const suffix = randomBytes(6).toString("hex");
  const tmpPath = `${resolved}.tmp-${process.pid}-${suffix}`;
  tempFilesToClean.add(tmpPath);

  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, "wx", fileMode);
    writeSync(fd, content, undefined, "utf8");
    closeSync(fd);
    fd = undefined;
    chmodSync(tmpPath, fileMode);
    renameSync(tmpPath, resolved);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors during cleanup
      }
    }
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore cleanup errors
      }
    }
    tempFilesToClean.delete(tmpPath);
  }
}

export function cleanupTempFiles(): void {
  for (const filePath of tempFilesToClean) {
    try {
      if (existsSync(filePath)) {
        unlinkSync(filePath);
      }
    } catch {
      // best-effort cleanup
    }
    tempFilesToClean.delete(filePath);
  }
}
