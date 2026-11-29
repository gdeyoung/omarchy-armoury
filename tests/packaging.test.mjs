#!/usr/bin/env node
// packaging.test.mjs — one install path.
//
// v0.5.0 shipped an install.sh whose file list had drifted from the tree: it
// copied five files and skipped every tab, Gauge.qml and InfoPair.qml, so an
// install from a clone left a plugin whose panel could not load its tabs. It
// also ran `omarchy plugin enable` and `omarchy bar put` itself. The standard
// Omarchy path is the only one now. The polkit helper was never installed by
// it (no sudo inside); that step stays documented on its own.
// Run: node --test tests/packaging.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test("the standard install path is the only install path", () => {
  assert.equal(existsSync(path.join(root, "install.sh")), false,
    "install.sh is back: its file list drifted from the tree and it installed a plugin without its tabs");
  const readme = readFileSync(path.join(root, "README.md"), "utf8");
  assert.match(readme, /omarchy plugin add https:\/\/github\.com\/gdeyoung\/omarchy-armoury\.git --enable/);
  // The README may say the installer is gone; it must not tell anyone to run it.
  assert.doesNotMatch(readme, /\.\/install\.sh/);
});

test("the polkit helper stays a separate, documented sudo step", () => {
  // Removing install.sh must not take the write path's documentation with it.
  const readme = readFileSync(path.join(root, "README.md"), "utf8");
  assert.match(readme, /sudo bash \S*helper\/install-helper\.sh/);
  assert.equal(existsSync(path.join(root, "helper", "install-helper.sh")), true);
});
