// Mirror of installGitPayload's pack loop (paperclipai 2026.1117.0 dist/index.js:38739-38800).
import fs from "node:fs"; import path from "node:path"; import { execFileSync } from "node:child_process";
const [co, out] = process.argv.slice(2);
const env = { ...process.env }; delete env.NODE_ENV;
const run = (cmd, args, extra = {}) => execFileSync(cmd, args, { cwd: co, env: { ...env, ...extra }, stdio: "inherit" });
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
ordered.forEach((e, i) => {
  const dir = path.join(co, e.dir);
  const pj = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  const bundled = pj.bundleDependencies ?? pj.bundledDependencies ?? [];
  if (bundled.length > 0) {
    const staged = path.join(out, `workspace-package-${i}`);
    run(process.execPath, [path.join(co, "scripts/prepare-bundled-package.mjs"), dir, staged]);
    run("npm", ["pack", staged, "--pack-destination", out]);
  } else {
    run("corepack", ["pnpm", "--dir", e.dir, "pack", "--pack-destination", out], { PAPERCLIP_RELEASE_REUSE_UI_DIST: "1" });
  }
});
execFileSync("npm", ["pack", "--pack-destination", out], { cwd: path.join(co, "cli"), env, stdio: "inherit" });
const v = JSON.parse(fs.readFileSync(path.join(co, "cli/package.json"), "utf8")).version;
const tgz = fs.readdirSync(out).filter((f) => f.endsWith(".tgz"));
const cli = `paperclipai-${v}.tgz`;
if (!tgz.includes(cli)) throw new Error(`no ${cli}`);
const ws = tgz.filter((f) => f !== cli);
if (ws.length !== ordered.length) throw new Error(`got ${ws.length} workspace tarballs, expected ${ordered.length}`);
fs.writeFileSync(path.join(out, "order.txt"), [cli, ...ws].map((f) => path.join(out, f)).join("\n") + "\n");
console.log(`packed ${ws.length} workspace packages + ${cli}`);
