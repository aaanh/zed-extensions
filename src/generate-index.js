import toml from "@iarna/toml";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { readTomlFile } from "./lib/fs.js";
import { readGitmodules } from "./lib/git.js";

const run = promisify(execFile);

const USAGE = `
generate-index [--previous index.json] [--out index/index.json]

Writes a registry index of every extension in extensions.toml, read from the
commit each submodule is pinned to. Nothing is compiled or packaged: zdot clones
the pinned commit and builds the extension on the user's machine.

Entries whose id, version and commit match the --previous index are reused.
`;

const INDEX_FORMAT_VERSION = 1;
const CONCURRENCY = 12;

const args = process.argv.slice(2);
let previousPath;
let outPath = "index/index.json";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-h" || args[i] === "--help") {
    console.log(USAGE);
    process.exit(0);
  } else if (args[i] === "--previous") {
    previousPath = args[++i];
  } else if (args[i] === "--out") {
    outPath = args[++i];
  } else {
    console.error(`no such flag: ${args[i]}`);
    process.exit(1);
  }
}

const extensionsToml = await readTomlFile("extensions.toml");
const gitModules = Object.values(await readGitmodules(".gitmodules"));
const pinnedRevisions = await readPinnedRevisions();

/** @type {Map<string, any>} */
const previousEntries = new Map();
if (previousPath) {
  try {
    const previous = JSON.parse(await fs.readFile(previousPath, "utf-8"));
    if (previous.format_version === INDEX_FORMAT_VERSION) {
      for (const entry of previous.extensions) {
        previousEntries.set(entryKey(entry.id, entry.version, entry.source.rev), entry);
      }
    }
  } catch (error) {
    console.warn(`ignoring previous index ${previousPath}: ${error}`);
  }
}

const workRoot = await fs.mkdtemp(path.join(os.tmpdir(), "zdot-index-"));
const queue = Object.entries(extensionsToml);
const entries = [];
const failures = [];

try {
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
} finally {
  await fs.rm(workRoot, { recursive: true, force: true });
}

async function worker() {
  for (let next = queue.pop(); next; next = queue.pop()) {
    const [id, info] = next;
    try {
      entries.push(await indexExtension(id, info));
    } catch (error) {
      failures.push(id);
      console.warn(`skipping ${id}: ${error instanceof Error ? error.message : error}`);
    }
  }
}

entries.sort((a, b) => a.id.localeCompare(b.id));
await fs.mkdir(path.dirname(outPath), { recursive: true });
await fs.writeFile(
  outPath,
  JSON.stringify({ format_version: INDEX_FORMAT_VERSION, extensions: entries }) + "\n",
);
console.log(`indexed ${entries.length} extensions, skipped ${failures.length}`);
if (entries.length === 0) {
  process.exit(1);
}

/** @param {string} id @param {{submodule: string, version: string, path?: string}} info */
async function indexExtension(id, info) {
  const submodule = gitModules.find((module) => module.path === info.submodule);
  if (!submodule) {
    throw new Error(`no .gitmodules entry for ${info.submodule}`);
  }
  const rev = pinnedRevisions.get(info.submodule);
  if (!rev) {
    throw new Error(`${info.submodule} is not pinned to a commit`);
  }

  const previous = previousEntries.get(entryKey(id, info.version, rev));
  if (previous) {
    return previous;
  }

  const gitDir = path.join(workRoot, id);
  await fs.mkdir(gitDir, { recursive: true });
  const git = (/** @type {string[]} */ ...gitArgs) =>
    run("git", gitArgs, { cwd: gitDir, maxBuffer: 64 * 1024 * 1024 }).then((result) => result.stdout);

  try {
    await git("init", "-q");
    await git("remote", "add", "origin", submodule.url);
    await git("fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", rev);

    const extensionPath = info.path ? info.path.replace(/\/$/, "") : "";
    const inside = (/** @type {string} */ name) => (extensionPath ? `${extensionPath}/${name}` : name);

    const files = (await git("ls-tree", "-r", "--name-only", "FETCH_HEAD"))
      .split("\n")
      .filter(Boolean);
    const filesIn = (/** @type {string} */ directory) =>
      files.filter((file) => file.startsWith(inside(directory) + "/"));

    if (!files.includes(inside("extension.toml"))) {
      throw new Error("no extension.toml");
    }
    const manifest = toml.parse(await git("show", `FETCH_HEAD:${inside("extension.toml")}`));
    if (manifest.id !== id) {
      throw new Error(`extension.toml id ${manifest.id} does not match ${id}`);
    }
    if (manifest.version !== info.version) {
      throw new Error(`extension.toml version ${manifest.version} does not match ${info.version}`);
    }

    const has = (/** @type {string} */ key) =>
      Boolean(manifest[key]) && Object.keys(manifest[key]).length > 0;
    const provides = [];
    if (manifest.themes?.length || filesIn("themes").some((file) => file.endsWith(".json"))) provides.push("themes");
    if (manifest.icon_themes?.length || filesIn("icon_themes").some((file) => file.endsWith(".json"))) provides.push("icon-themes");
    if (manifest.languages?.length || filesIn("languages").some((file) => file.endsWith("/config.toml"))) provides.push("languages");
    if (has("grammars")) provides.push("grammars");
    if (has("language_servers")) provides.push("language-servers");
    if (has("context_servers")) provides.push("context-servers");
    if (manifest.snippets || files.includes(inside("snippets.json")) || filesIn("snippets").length > 0) provides.push("snippets");
    if (has("debug_adapters")) provides.push("debug-adapters");
    provides.sort();

    const isRust = manifest.lib?.kind === "Rust" || files.includes(inside("Cargo.toml"));
    let wasmApiVersion = manifest.lib?.version ?? null;
    if (isRust && files.includes(inside("Cargo.toml"))) {
      const cargo = toml.parse(await git("show", `FETCH_HEAD:${inside("Cargo.toml")}`));
      const dependency = cargo.dependencies?.zed_extension_api;
      const requirement = typeof dependency === "string" ? dependency : dependency?.version;
      if (typeof requirement === "string") {
        wasmApiVersion = requirement.replace(/^[\^~=\s]+/, "");
      }
    }

    const publishedAt = (await git("show", "-s", "--format=%cI", "FETCH_HEAD")).trim();

    return {
      id,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description ?? null,
      authors: manifest.authors ?? [],
      repository: manifest.repository ?? submodule.url,
      schema_version: manifest.schema_version ?? 0,
      wasm_api_version: wasmApiVersion,
      provides,
      published_at: publishedAt,
      source: { url: submodule.url, rev, path: extensionPath || null },
      build: {
        rust: isRust,
        grammars: has("grammars"),
      },
    };
  } finally {
    await fs.rm(gitDir, { recursive: true, force: true });
  }
}

/** @returns {Promise<Map<string, string>>} */
async function readPinnedRevisions() {
  const { stdout } = await run("git", ["ls-tree", "-r", "HEAD"], { maxBuffer: 64 * 1024 * 1024 });
  const revisions = new Map();
  for (const line of stdout.split("\n")) {
    const match = line.match(/^160000 commit ([0-9a-f]{40})\t(.+)$/);
    if (match) {
      revisions.set(match[2], match[1]);
    }
  }
  return revisions;
}

/** @param {string} id @param {string} version @param {string} rev */
function entryKey(id, version, rev) {
  return `${id}@${version}#${rev}`;
}
