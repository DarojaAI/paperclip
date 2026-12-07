// Payload lockfile helper (DAR-1077 item 2).
//   node payload-lock.mjs strip <lock>          relock: drop `integrity` from the local file:../.tgz
//                                               entries (their bytes carry the build commit, so
//                                               they cannot be pinned by hash in the same commit)
//   node payload-lock.mjs check <lock> <tgzdir> build: fail unless every local entry's dependency
//                                               maps equal its tarball's package.json, and every
//                                               other entry is a registry tarball with sha512
//                                               integrity or a bundled file; set local versions
//                                               from the tarballs (the stamp) in this working copy
import fs from "node:fs"; import path from "node:path"; import { execFileSync } from "node:child_process";
const [cmd, lockPath, tgzDir] = process.argv.slice(2);
const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
if (lock.lockfileVersion !== 3) throw new Error(`lockfileVersion ${lock.lockfileVersion}, expected 3`);
const LOCAL = "file:../.tgz/", REGISTRY = "https://registry.npmjs.org/";
const MAPS = ["dependencies", "optionalDependencies", "peerDependencies"];
const same = (a = {}, b = {}) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
const bad = [];
for (const [key, e] of Object.entries(lock.packages)) {
  if (key === "") continue;
  const local = (e.resolved ?? "").startsWith(LOCAL);
  if (cmd === "strip") { if (local) delete e.integrity; continue; }
  if (cmd !== "check") throw new Error(`unknown command ${cmd}`);
  if (local) {
    const file = path.join(tgzDir, e.resolved.slice(LOCAL.length));
    const pj = JSON.parse(execFileSync("tar", ["-xOzf", file, "package/package.json"], { encoding: "utf8" }));
    for (const m of MAPS) if (!same(e[m], pj[m])) bad.push(`${key}: ${m} differ from ${path.basename(file)}; relock`);
    e.version = pj.version;
  } else if (e.inBundle) {
    continue;
  } else if (!(e.resolved ?? "").startsWith(REGISTRY) || !/^sha512-/.test(e.integrity ?? "")) {
    bad.push(`${key}: not a pinned registry tarball (resolved=${e.resolved} integrity=${e.integrity})`);
  }
}
if (bad.length) { console.error(bad.join("\n")); process.exit(1); }
fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
