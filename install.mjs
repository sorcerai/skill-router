#!/usr/bin/env node
// Links this repo into the places that load it, so both front ends track the
// checkout instead of drifting copies:
//   ~/.claude/skill-router            -> repo        (lib.mjs import path)
//   ~/.omp/agent/extensions/skill-router -> repo/omp-extension (OMP native tools)
// The OMP link is skipped when OMP isn't installed. Never clobbers anything.
import { lstat, mkdir, readlink, realpath, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const home = process.env.HOME || os.homedir();
if (!home) {
  console.error("error: HOME is not set; cannot locate ~/.claude/skill-router");
  process.exit(1);
}

const repoDir = await realpath(path.dirname(fileURLToPath(import.meta.url)));

// `parent` must already exist for optional links (OMP): a missing ~/.omp means
// OMP isn't installed, and we don't create trees for tools that aren't there.
const LINKS = [
  {
    target: path.join(home, ".claude", "skill-router"),
    source: repoDir,
    createParent: true,
  },
  {
    target: path.join(home, ".omp", "agent", "extensions", "skill-router"),
    source: path.join(repoDir, "omp-extension"),
    createParent: false,
  },
];

async function pointsAt(target, source) {
  const link = await readlink(target);
  const resolved = path.isAbsolute(link) ? link : path.resolve(path.dirname(target), link);
  return (await realpath(resolved)) === source;
}

// Returns true on success, false if the target is occupied by something else.
async function ensureLink({ target, source, createParent }) {
  const parent = path.dirname(target);
  try {
    if (createParent) await mkdir(parent, { recursive: true });
    else await lstat(parent);
  } catch (err) {
    if (!createParent && err?.code === "ENOENT") {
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
        await rm(target);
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

let ok = true;
for (const link of LINKS) {
  if (!(await ensureLink(link))) ok = false;
}
process.exit(ok ? 0 : 1);
