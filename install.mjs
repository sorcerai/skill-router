#!/usr/bin/env node
// Link the OMP transport and its sibling library as one checkout.
// Skip absent OMP installs and never modify a separate Claude library.
import { lstat, readlink, realpath, symlink, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const home = process.env.HOME || os.homedir();
if (!home) {
  console.error("error: HOME is not set; cannot locate ~/.omp/agent/extensions");
  process.exit(1);
}

const repoDir = await realpath(path.dirname(fileURLToPath(import.meta.url)));

const target = path.join(home, ".omp", "agent", "extensions", "skill-router");
const source = path.join(repoDir, "omp-extension");

async function pointsAt(target, source) {
  const link = await readlink(target);
  const resolved = path.isAbsolute(link) ? link : path.resolve(path.dirname(target), link);
  return (await realpath(resolved)) === source;
}

// Returns true on success, false if the target is occupied by something else.
async function ensureLink(target, source) {
  const parent = path.dirname(target);
  try {
    await lstat(parent);
  } catch (err) {
    if (err?.code === "ENOENT") {
      console.log(`skipped: ${parent} does not exist`);
      return true;
    }
    console.error(`error: cannot use ${parent}: ${err.message}`);
    return false;
  }

  let st;
  try {
    st = await lstat(target);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
    await symlink(source, target, "dir");
    console.log(`linked: ${target} -> ${source}`);
    return true;
  }

  if (st.isSymbolicLink()) {
    try {
      if (await pointsAt(target, source)) {
        console.log(`already linked: ${target} -> ${source}`);
        return true;
      }
    } catch (err) {
      if (err?.code === "ENOENT") {
        await unlink(target);
        await symlink(source, target, "dir");
        console.log(`recreated dangling symlink: ${target} -> ${source}`);
        return true;
      }
      throw err;
    }
  }

  console.error(`error: refusing to clobber ${target}`);
  console.error(`Move or remove it first, then run: node ${path.join(repoDir, "install.mjs")}`);
  return false;
}

process.exit((await ensureLink(target, source)) ? 0 : 1);
