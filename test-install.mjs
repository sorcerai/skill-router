#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const installScript = path.join(here, "install.mjs");
const repoReal = realpathSync(here);
const tempHome = mkdtempSync(path.join(os.tmpdir(), "skill-router-install-test-"));
const target = path.join(tempHome, ".omp", "agent", "extensions", "skill-router");

function runInstall() {
  return execFileSync(process.execPath, [installScript], {
    cwd: here,
    env: { ...process.env, HOME: tempHome },
    encoding: "utf8",
  });
}

function assertLinked() {
  assert.equal(lstatSync(target).isSymbolicLink(), true);
  assert.equal(realpathSync(target), path.join(repoReal, "omp-extension"));
}

try {
  runInstall();
  assert.equal(existsSync(path.join(tempHome, ".omp")), false, "install must not create an absent OMP tree");
  assert.equal(existsSync(path.join(tempHome, ".claude")), false, "OMP must not create a separate Claude library alias");
  mkdirSync(path.dirname(target), { recursive: true });
  runInstall();
  assertLinked();

  runInstall();
  assertLinked();

  unlinkSync(target);
  symlinkSync(path.join(tempHome, "missing-target"), target);
  runInstall();
  assertLinked();

  unlinkSync(target);
  const otherTarget = path.join(tempHome, "other-target");
  mkdirSync(otherTarget);
  symlinkSync(otherTarget, target);
  const otherSymlink = spawnSync(process.execPath, [installScript], {
    cwd: here,
    env: { ...process.env, HOME: tempHome },
    encoding: "utf8",
  });
  assert.notEqual(otherSymlink.status, 0);
  assert.equal(realpathSync(target), realpathSync(otherTarget));

  unlinkSync(target);
  mkdirSync(target);
  const occupied = spawnSync(process.execPath, [installScript], {
    cwd: here,
    env: { ...process.env, HOME: tempHome },
    encoding: "utf8",
  });
  assert.notEqual(occupied.status, 0);
  assert.equal(existsSync(target), true);
  assert.equal(lstatSync(target).isDirectory(), true);

  // A separately installed Claude library must not block or be changed by OMP.
  rmSync(target, { recursive: true });
  const claudeTarget = path.join(tempHome, ".claude", "skill-router");
  mkdirSync(path.dirname(claudeTarget));
  symlinkSync(otherTarget, claudeTarget);
  runInstall();
  assertLinked();
  assert.equal(realpathSync(claudeTarget), realpathSync(otherTarget));

  console.log("install tests passed");
} finally {
  rmSync(tempHome, { recursive: true, force: true });
}
