// Mirror of installGitPayload's pack loop (paperclipai 2026.1117.0 dist/index.js:38739-38800).
// Usage: node pack-payload.mjs <checkout> <out-dir>
// Writes <out>/<name>.tgz with fixed names (no version in the name) and <out>/package.json, the
// payload manifest that .daroja/payload/package.json must equal (DAR-1077).
import fs from "node:fs"; import path from "node:path"; import { execFileSync } from "node:child_process";
const [co, out] = process.argv.slice(2);
// Child processes get an allow-listed environment, never the caller's whole env (DAR-1077 item 5).
// Anything else (tokens, ACTIONS_ID_TOKEN_REQUEST_*, GITHUB_*, RUNNER_*, NODE_OPTIONS, npm_config_*
// other than the cache/store paths below) is dropped. NODE_ENV is dropped on purpose.
const ALLOW = [
  "PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ", "CI", "SOURCE_DATE_EPOCH",
  "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "COREPACK_HOME", "PNPM_HOME",
  "npm_config_cache", "npm_config_store_dir",
  "CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN", "CARGO_BUILD_JOBS", "RUSTFLAGS",
  "PAPERCLIP_BUILD_COMMIT", "PAPERCLIP_BUNDLED_LOCK_DIR", "PAPERCLIP_BUNDLED_LOCK_OUT", // read by npm-shim/npm
];
const env = Object.fromEntries(ALLOW.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
// The shim is copied and made executable here, so a lost file mode (e.g. a web-UI upload) cannot
// make PATH lookup skip it and fall through to an unlocked `npm install`.
const shimDir = fs.mkdtempSync(path.join(out, ".npm-shim-"));
fs.copyFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "npm-shim", "npm"), path.join(shimDir, "npm"));
fs.chmodSync(path.join(shimDir, "npm"), 0o755);
const realNpm = (env.PATH ?? "").split(path.delimiter).map((d) => path.join(d, "npm"))
  .find((f) => { try { fs.accessSync(f, fs.constants.X_OK); return true; } catch { return false; } });
if (!realNpm) throw new Error("npm not found on PATH");
const run = (cmd, args, extra = {}, cwd = co) => execFileSync(cmd, args, { cwd, env: { ...env, ...extra }, stdio: "inherit" });
const manifest = JSON.parse(fs.readFileSync(path.join(co, "scripts/release-package-manifest.json"), "utf8"));
const byName = new Map(manifest.map((e) => [e.name, e]));
const seen = new Set(), visiting = new Set(), ordered = [];
const visit = (n) => {
  if (seen.has(n)) return; if (visiting.has(n)) throw new Error(`cycle ${n}`);
  const e = byName.get(n); if (!e) throw new Error(`missing from manifest: ${n}`);
  visiting.add(n);
  const pj = JSON.parse(fs.readFileSync(path.join(co, e.dir, "package.json"), "utf8"));
  for (const s of ["dependencies", "optionalDependencies", "peerDependencies"])
    for (const d of Object.keys(pj[s] ?? {})) if (d.startsWith("@paperclipai/")) visit(d);
  visiting.delete(n); seen.add(n); ordered.push(e);
};
visit("@paperclipai/server");
const versionOf = new Map(manifest.map((e) => [e.name, JSON.parse(fs.readFileSync(path.join(co, e.dir, "package.json"), "utf8")).version]));
const fixed = (name) => `${name.replace(/^@/, "").replace("/", "-")}.tgz`;
// Pack one package into a private directory, then move its single tarball to the fixed name.
const packInto = (name, i, pack) => {
  const tmp = path.join(out, `.pack-${i}`); fs.mkdirSync(tmp);
  pack(tmp);
  const got = fs.readdirSync(tmp).filter((f) => f.endsWith(".tgz"));
  if (got.length !== 1) throw new Error(`${name}: expected one tarball, got ${got.join(",") || "none"}`);
  fs.renameSync(path.join(tmp, got[0]), path.join(out, fixed(name))); fs.rmdirSync(tmp);
};
ordered.forEach((e, i) => {
  const dir = path.join(co, e.dir);
  const pj = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  const bundled = pj.bundleDependencies ?? pj.bundledDependencies ?? [];
  packInto(e.name, i, (tmp) => {
    if (bundled.length > 0) {
      const staged = path.join(out, `workspace-package-${i}`);
      // Upstream script, unchanged; its one `npm install` goes through the lockfile shim.
      run(process.execPath, [path.join(co, "scripts/prepare-bundled-package.mjs"), dir, staged],
        { PATH: `${shimDir}${path.delimiter}${env.PATH}`, PAPERCLIP_REAL_NPM: realNpm });
      if (env.PAPERCLIP_BUNDLED_LOCK_DIR) { // proof that the shim's npm ci ran with the committed lock
        const lock = path.join(env.PAPERCLIP_BUNDLED_LOCK_DIR, `${e.name.replace(/^@/, "").replace("/", "-")}.package-lock.json`);
        if (!fs.readFileSync(path.join(staged, "package-lock.json")).equals(fs.readFileSync(lock)))
          throw new Error(`${e.name}: staged package-lock.json is not the committed ${lock}`);
      }
      // --ignore-scripts as upstream release-lib.sh run_bundled_npm_pack/publish: the staged
      // manifest still lists the source prepack (prepare:ui-dist && build), already done.
      run("npm", ["pack", staged, "--pack-destination", tmp, "--ignore-scripts"]);
    } else {
      // pnpm 9's pack rewrites `workspace:*` specs asynchronously, so their key order in the
      // packed package.json varies between builds (DAR-1077). Write the exact versions first
      // (what pnpm would write), keeping key order; pnpm then has nothing to rewrite.
      let changed = false;
      for (const s of ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"])
        for (const [k, v] of Object.entries(pj[s] ?? {})) {
          if (typeof v !== "string" || !v.startsWith("workspace:")) continue;
          if (v !== "workspace:*" || !versionOf.has(k)) throw new Error(`${e.name}: cannot pin ${k}@${v}`);
          pj[s][k] = versionOf.get(k); changed = true;
        }
      if (changed) fs.writeFileSync(path.join(dir, "package.json"), `${JSON.stringify(pj, null, 2)}\n`);
      // Scripts stay on here: ui, hermes-paperclip-adapter and plugin-workspace-diff need their
      // first-party prepack/postpack (they write the publish package.json and restore it).
      run("corepack", ["pnpm", "--dir", e.dir, "pack", "--pack-destination", tmp], { PAPERCLIP_RELEASE_REUSE_UI_DIST: "1" });
    }
  });
});
packInto("paperclipai", ordered.length, (tmp) => run("npm", ["pack", "--pack-destination", tmp, "--ignore-scripts"], {}, path.join(co, "cli")));
// Same top-level set as `npm install <all tarballs>` in installGitPayload, as a committed manifest.
const names = ["paperclipai", ...ordered.map((e) => e.name)].sort();
const payload = { name: "paperclip-payload", private: true,
  dependencies: Object.fromEntries(names.map((n) => [n, `file:../.tgz/${fixed(n)}`])) };
fs.writeFileSync(path.join(out, "package.json"), `${JSON.stringify(payload, null, 2)}\n`);
console.log(`packed ${ordered.length} workspace packages + paperclipai`);
