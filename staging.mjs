import { lstatSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import path from "node:path";

// A pathname alone isn't ownership: another process can replace even a private
// temporary directory while a generator, scanner or indexer is running.
function identity(st) {
  return `${st.dev}:${st.ino}:${st.birthtimeNs}`;
}

export function directoryIdentity(dir) {
  const st = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isDirectory()) throw new Error(`Refusing non-directory or symlink: ${dir}`);
  return identity(st);
}

export function privateDirectory(prefix) {
  const dir = realpathSync(mkdtempSync(prefix));
  const original = directoryIdentity(dir);
  function owned() {
    const st = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    return st?.isDirectory() && identity(st) === original && realpathSync(dir) === dir;
  }
  return {
    dir,
    check() {
      if (!owned()) throw new Error(`Refusing changed staging directory: ${dir}`);
    },
    cleanup() {
      if (owned()) rmSync(dir, { recursive: true });
    },
  };
}

// Only the old, checked destination may be discarded. Keep the backup outside
// the new tree so even an interrupted swap leaves a complete copy recoverable.
export function publishDirectory(source, dest, expected, backupPrefix, onPublished) {
  const incoming = directoryIdentity(source);
  if (!incoming || directoryIdentity(dest) !== expected) throw new Error(`Destination changed: ${dest}`);
  if (!expected && !onPublished) return renameSync(source, dest);
  const backup = expected && privateDirectory(backupPrefix);
  const previous = backup && path.join(backup.dir, "old");
  let saved = false;
  try {
    if (backup) {
      renameSync(dest, previous);
      saved = true;
    }
    try {
      if (saved && directoryIdentity(previous) !== expected) throw new Error(`Destination changed: ${dest}`);
      renameSync(source, dest);
      if (onPublished) {
        try {
          onPublished();
        } catch (err) {
          if (directoryIdentity(dest) === incoming) renameSync(dest, source);
          throw err;
        }
      }
    } catch (err) {
      if (saved) {
        if (lstatSync(dest, { throwIfNoEntry: false })) throw new Error(`${err.message}; previous directory retained at ${previous}`);
        renameSync(previous, dest);
        saved = false;
      }
      throw err;
    }
    saved = false;
  } finally {
    if (!saved) backup?.cleanup();
  }
}
