#!/usr/bin/env node
// Keep the cloned Herdr mods in sync with Herdr's shipped defaults.
//
//   scripts/sync.mjs status          the tag we cloned from vs the latest tag
//   scripts/sync.mjs update [TAG]    3-way merge TAG (default: latest) into our clones
//   scripts/sync.mjs install         copy this repo's mods and layouts into the Herdr home
//
// The shipped mods live in github.com/herdrdev/herdr-app under defaults/. The tag
// we last merged is recorded in `cloned_from.version` (layout and mod.json), so
// `update` fetches that tag as the merge base and TAG as the new version, then
// merges base -> new into each clone with `git merge-file`. Our edits stay and
// upstream's changes come in. A conflict leaves <<<<<<< markers in the clone:
// fix them by hand (the new tag is already recorded).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = process.env.HERDR_HOME ?? path.join(os.homedir(), ".config/herdr-app");
const REPO = process.env.HERDR_APP_REPO ?? "https://github.com/herdrdev/herdr-app";
const SIDEBAR = path.join(ROOT, "project-sidebar");

// clone mod name -> shipped mod it is cloned from
const CLONES = { "project-sidebar-side": "sheet-side", "project-sidebar-tabs": "sheet-tabs" };
// layout file -> [shipped layout, { shipped mod: clone mod }]
const LAYOUTS = {
  "project-sidebar": ["main", { "sheet-side": "project-sidebar-side", "sheet-tabs": "project-sidebar-tabs" }],
};
// Mods that older versions of this repo installed and that nothing uses any more.
const OBSOLETE = ["initials-badge-agents", "initials-badge-spaces", "mark-unread-agents", "mark-unread-tabs"];

const die = (msg) => { console.error(msg); process.exit(1); };
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const writeJson = (p, v) => fs.writeFileSync(p, JSON.stringify(v, null, 2) + "\n");

function git(...args) {
  const r = spawnSync("git", args, { encoding: "utf8" });
  if (r.status) die(`git ${args.join(" ")} failed:\n${r.stderr}`);
  return r.stdout;
}

const latestTag = () =>
  git("ls-remote", "--tags", "--refs", "--sort=-v:refname", REPO).split("refs/tags/")[1].split(/\s/)[0];

/** The shipped defaults of one tag, in a temp dir. */
function fetch(tag) {
  const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-app-")), "app");
  git("clone", "--quiet", "--depth", "1", "--branch", tag, REPO, dest);
  return path.join(dest, "defaults");
}

const layoutPath = (name) => path.join(SIDEBAR, "layouts", `${name}.json`);
const clonedTag = () => readJson(layoutPath(Object.keys(LAYOUTS)[0])).cloned_from.version;

function files(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name !== ".DS_Store")
    .map((e) => path.relative(dir, path.join(e.parentPath ?? e.path, e.name)).split(path.sep).join("/"))
    .sort();
}

function writeModJson(cloneDir, shippedDir, shippedName, version) {
  const meta = readJson(path.join(shippedDir, "mod.json"));
  meta.cloned_from = { name: shippedName, version };
  writeJson(path.join(cloneDir, "mod.json"), meta);
}

function buildLayout(name, defaults, version) {
  const [shipped, swap] = LAYOUTS[name];
  const layout = readJson(path.join(defaults, "layouts", `${shipped}.json`));
  const walk = (n) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (n && typeof n === "object") {
      if (n.content && swap[n.content.mod]) n.content.mod = swap[n.content.mod];
      Object.values(n).forEach(walk);
    }
  };
  walk(layout);
  const { id, ...rest } = layout;
  return { id, cloned_from: { name: shipped, version }, ...rest };
}

function status() {
  const base = clonedTag(), latest = latestTag();
  console.log(`cloned from: ${base}\nlatest:      ${latest}`);
  console.log(base === latest ? "in sync" : "out of date: run `scripts/sync.mjs update`");
}

function update(tag = latestTag()) {
  const baseTag = clonedTag();
  if (baseTag === tag) return console.log(`already on ${tag}`);
  const [old, next] = [fetch(baseTag), fetch(tag)];
  const conflicts = [];
  for (const [clone, shipped] of Object.entries(CLONES)) {
    const ours = path.join(SIDEBAR, "mods", clone);
    const [oldDir, newDir] = [path.join(old, "mods", shipped), path.join(next, "mods", shipped)];
    for (const f of files(newDir)) {
      if (f === "mod.json") continue;
      const [n, b, o] = [path.join(newDir, f), path.join(oldDir, f), path.join(ours, f)];
      if (!fs.existsSync(o)) {
        if (fs.existsSync(b)) continue; // we deleted it on purpose
        fs.mkdirSync(path.dirname(o), { recursive: true });
        fs.copyFileSync(n, o);
        console.log(`added     ${clone}/${f}`);
      } else if (!fs.existsSync(b)) {
        console.log(`CONFLICT  ${clone}/${f}: new upstream file clashes with ours, merge by hand`);
        conflicts.push(`${clone}/${f}`);
      } else if (!fs.readFileSync(n).equals(fs.readFileSync(b))) {
        const r = spawnSync("git", ["merge-file", "-L", "ours", "-L", baseTag, "-L", tag, o, b, n]);
        if (r.status) {
          console.log(`CONFLICT  ${clone}/${f}: ${r.status} hunk(s)`);
          conflicts.push(`${clone}/${f}`);
        } else console.log(`merged    ${clone}/${f}`);
      }
    }
    for (const f of files(oldDir)) {
      if (f !== "mod.json" && !fs.existsSync(path.join(newDir, f)) && fs.existsSync(path.join(ours, f))) {
        fs.rmSync(path.join(ours, f));
        console.log(`removed   ${clone}/${f} (gone upstream)`);
      }
    }
    writeModJson(ours, newDir, shipped, tag);
  }
  for (const name of Object.keys(LAYOUTS)) writeJson(layoutPath(name), buildLayout(name, next, tag));
  console.log(`\nsynced ${baseTag} -> ${tag}.`);
  if (conflicts.length) die(`resolve the <<<<<<< markers in:\n  ${conflicts.join("\n  ")}`);
  console.log("Review `git diff`, then `scripts/sync.mjs install`.");
}

function install() {
  for (const folder of ["project-sidebar", "project-picker"]) {
    for (const kind of ["mods", "layouts"]) {
      const src = path.join(ROOT, folder, kind);
      if (fs.existsSync(src)) {
        fs.cpSync(src, path.join(HOME, kind), { recursive: true, filter: (p) => path.basename(p) !== ".DS_Store" });
      }
    }
  }
  for (const m of OBSOLETE) {
    const dir = path.join(HOME, "mods", m);
    if (fs.existsSync(dir)) { fs.rmSync(dir, { recursive: true }); console.log(`removed obsolete mod ${m}`); }
  }
  console.log(`installed into ${HOME}. Run \`herdr server reload-config\` or restart Herdr.`);
}

const [cmd, ...args] = process.argv.slice(2);
const cmds = { status, update, install };
if (!cmds[cmd] || args.length > (cmd === "update" ? 1 : 0)) die(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 12).map((l) => l.slice(3)).join("\n"));
cmds[cmd](...args);
