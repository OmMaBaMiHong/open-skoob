import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { serveDependencyResolver } from "./resolver-transport.mjs";

// Use exactly the npm implementation that will later execute npm ci. No
// registry access, package extraction, user scripts or workspace mounts here.
const require = createRequire("/usr/local/lib/node_modules/npm/package.json");
const Arborist = require("@npmcli/arborist");
const validateLockfile = require("./lib/utils/validate-lockfile.js");
const npmVersion = require("./package.json").version;
serveDependencyResolver("selection.json", async () => {
  const input = JSON.parse(await readFile("/tmp/project/selection.json", "utf8"));
  if (typeof input.packageJson !== "string" || typeof input.lock !== "string") throw new Error("Invalid locked input");
  await writeFile("/tmp/project/package.json", input.packageJson);
  await writeFile("/tmp/project/package-lock.json", input.lock);
  const options = { path: "/tmp/project", cache: "/tmp/cache", packageLock: true, save: false,
    ignoreScripts: true, offline: true, audit: false, fund: false, npmVersion, nodeVersion: process.version };
  const virtual = await new Arborist(options).loadVirtual();
  const ideal = await new Arborist(options).buildIdealTree();
  const errors = validateLockfile(new Map(virtual.inventory), ideal.inventory);
  if (errors.length) throw new Error(`package.json and package-lock.json are out of sync: ${errors.join("; ")}`);
  return JSON.stringify([...ideal.inventory.values()].filter(node => !node.isRoot && !node.inert && !node.extraneous).map(node => node.location).sort());
}, 10 * 1024 * 1024);
