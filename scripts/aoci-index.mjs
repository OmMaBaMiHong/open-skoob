#!/usr/bin/env node
/**
 * AOCI batch indexer for skoob.
 * Scans source dirs, asks LLM to author FRAS entries, submits via aoci update-entry.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const root = process.cwd();
const AOCI = process.env.AOCI_BIN || path.join(process.env.HOME, ".local/bin/aoci");
const DEEPSEEK_KEY = process.env.DEEPSEEK_API_KEY;
const limit = parseInt(arg("--limit", "0")) || 0;
const dryRun = process.argv.includes("--dry-run");
const verbose = process.argv.includes("--verbose");

const importantDirs = [
  "packages/core/src",
  "packages/studio/src",
  "packages/web/src",
  "packages/engine-contracts/src",
  "packages/engines",
];

// --- AOCI starter Meta dictionaries (from aoci.meta.txt) ---
// A Layer + B Module must be from these sets
const VALID_A = new Set(["C","E","A","D","K","M","P","I","R","L","F","O","T","S","X","Z"]);
const VALID_B = new Set(["G","U","B","D","I","N","M","S","C","O","R","P","W","A","H","L","V","Q","E","Z"]);
// E Scale thresholds from meta: T<100, S=100-200, M=200-400, L>400

const SKIP_DIRS = new Set([
  "node_modules", "dist", ".zcode", ".git", "coverage", "tmp",
  "__pycache__", ".venv", ".pytest_cache", ".turbo", ".next",
  "genres", // .md files for genres, not source
]);
const exts = new Set([".ts", ".tsx", ".js", ".jsx", ".json", ".yml", ".yaml", ".sql"]);

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  const items = fs.readdirSync(dir, { withFileTypes: true });
  const out = [];
  for (const item of items) {
    if (SKIP_DIRS.has(item.name)) continue;
    const full = path.join(dir, item.name);
    if (item.isDirectory()) out.push(...walk(full));
    else {
      const ext = path.extname(item.name);
      if (exts.has(ext)) out.push(full);
    }
  }
  return out;
}

function arg(name, def) {
  const i = process.argv.indexOf(name);
  if (i >= 0) return process.argv[i + 1] ?? def;
  for (const a of process.argv) {
    if (a.startsWith(name + "=")) return a.slice(name.length + 1);
  }
  return def;
}

function sha256(filepath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filepath)).digest("hex");
}

function countLines(filepath) {
  try { return fs.readFileSync(filepath, "utf8").split("\n").length; }
  catch { return 0; }
}

// A+B domain letters (valid starter Meta symbols)
function aLayer(relPath) {
  // Layer classification
  if (relPath.includes("api/") || relPath.includes("routes") || relPath.includes("pages/")) return "A"; // ApplicationOrchestration
  if (relPath.includes("agents/") || relPath.includes("play/") || relPath.includes("creation-loop")) return "D"; // DomainLogic
  if (relPath.includes("db/")) return "P"; // Persistence
  if (relPath.includes("llm/")) return "I"; // IntegrationAdapter
  if (relPath.includes("skills/") || relPath.includes("engines/")) return "D";
  if (relPath.includes(".test.") || relPath.includes("__tests__")) return "T"; // TestValidation
  if (relPath.includes("schemas/") || relPath.includes("contracts/") || relPath.includes("types")) return "L"; // LibrarySDK
  if (relPath.includes("components/")) return "A";
  if (relPath.includes("hooks/") || relPath.includes("runtime")) return "R"; // RuntimeFoundation
  if (path.extname(relPath) === ".json") return "F"; // DeclarativeConfiguration
  return "C"; // SharedFoundation (default)
}

function bModule(relPath) {
  // Module classification
  if (relPath.includes("agents/") || relPath.includes("play/")) return "B"; // CoreBusiness
  if (relPath.includes("web/src/pages") || relPath.includes("components/")) return "U"; // UserInteraction
  if (relPath.includes("db/") || relPath.includes("memory")) return "D"; // DataState
  if (relPath.includes("llm/")) return "G"; // CrossDomain (AI is cross-cutting)
  if (relPath.includes("api/") || relPath.includes("routes")) return "B"; // CoreBusiness
  if (relPath.includes(".test.") || relPath.includes("__tests__")) return "Q"; // QualityAssurance
  if (relPath.includes("engines/")) return "B";
  return "G"; // CrossDomain (default for unknown)
}

function importanceLevel(relPath, lines) {
  if (relPath.includes("index.ts") || relPath.includes("api/") || relPath.includes("controllers/")) return 8;
  if (relPath.includes("agents/") || relPath.includes("engines/")) return 8;
  if (relPath.includes("db/") || relPath.includes("llm/") || relPath.includes("provider")) return 7;
  if (relPath.includes("pages/") || relPath.includes("components/")) return 5;
  if (relPath.includes(".test.") || relPath.includes("__tests__")) return 2;
  if (relPath.includes("schemas/") || relPath.includes("contracts/") || relPath.includes("types")) return 6;
  if (relPath.includes("store") || relPath.includes("model")) return 6;
  if (lines < 20) return 2;
  if (lines < 50) return 3;
  return 5;
}

// E Scale from skoob's aoci.meta.txt:
// L-large>400, M-medium200-400, S-small100-200, T-tiny<100
function scaleLetter(lines) {
  if (lines < 100) return "T";
  if (lines <= 200) return "S";
  if (lines <= 400) return "M";
  return "L";
}

function computeTag(relPath, lines) {
  const a = aLayer(relPath);
  const b = bModule(relPath);
  const c = importanceLevel(relPath, lines);
  const e = scaleLetter(lines);
  return `${a}${b}${c}${e}`;
}

function truncate(content, maxChars = 5000) {
  if (content.length <= maxChars) return content;
  const half = Math.floor(maxChars / 2);
  return content.slice(0, half) + "\n...TRUNCATED...\n" + content.slice(-half);
}

async function deepseekGenerate(content, relPath, basename, lines, tag) {
  const prompt = `You are writing FRAS index entries for the skoob TypeScript/Node.js project.

Produce EXACTLY ONE LINE following this template (single line only, no newlines):
${basename}[${tag}]: F: <one concise English sentence describing the file's core responsibility> | R: - | A: - | S: -

STRICT RULES:
- The TAG is fixed: "${tag}". Do NOT change any letters or numbers.
- filename before [TAG] must be exactly "${basename}" (just the filename, no directory)
- Each field MUST have ONE SPACE after each colon: "F: description" not "F:desc"
- R:, A:, S: all get "-" (just a hyphen)
- F: must be ONE concise English sentence about what this file does
- Output ONLY the single entry line. No markdown, no code fences, no explanation.
- Use English only. Keep F: short (under 100 chars). No pipe characters in descriptions.

File: ${relPath} (${lines} lines)
Content:
${truncate(content, 4500)}

Now output the single FRAS line:`;

  const resp = await fetch("https://api.deepseek.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${DEEPSEEK_KEY}`,
    },
    body: JSON.stringify({
      model: "deepseek-coder",
      messages: [{ role: "user", content: prompt }],
      temperature: 0.01,
      max_tokens: 300,
    }),
  });
  if (!resp.ok) {
    const err = await resp.text();
    throw new Error(`API ${resp.status}: ${err.slice(0, 200)}`);
  }
  const data = await resp.json();
  let text = data.choices[0].message.content.trim();
  text = text.split("\n")[0].trim().replace(/^`+|\s*`+$/g, "");
  return text;
}

async function aociUpdate(relPath, sha, entry) {
  const args = ["--repo", root, "update-entry", "--path", relPath, "--source-sha256", sha, "--entry", entry];
  return new Promise((resolve, reject) => {
    const proc = spawn(AOCI, args);
    let out = "", err = "";
    proc.stdout.on("data", d => out += d);
    proc.stderr.on("data", d => err += d);
    proc.on("close", code => {
      if (code === 0) resolve(out + err);
      else reject(new Error((err || out).split("\n")[0].slice(0, 400)));
    });
  });
}

// --- Main ---
if (!fs.existsSync(AOCI)) { console.error(`aoci not found at ${AOCI}`); process.exit(1); }
if (!DEEPSEEK_KEY) { console.error("DEEPSEEK_API_KEY not set"); process.exit(1); }

const allFiles = [];
for (const d of importantDirs) {
  allFiles.push(...walk(path.join(root, d)));
}
let files = allFiles;
if (limit > 0) files = files.slice(0, limit);
console.log(`AOCI batch indexer: ${files.length} files${dryRun ? " (DRY RUN)" : ""}`);
console.log(`Valid A: ${[...VALID_A].join("")}  Valid B: ${[...VALID_B].join("")}`);
console.log(`E Scale: T<100 S=100-200 M=200-400 L>400\n`);

let done = 0, ok = 0, fail = 0, skipped = 0;

for (const filepath of files) {
  const rel = filepath.replace(root + "/", "");
  const basename = path.basename(filepath);
  const lines = countLines(filepath);
  const sha = sha256(filepath);
  const tag = computeTag(rel, lines);

  // Validate tag
  const aOk = VALID_A.has(tag[0]);
  const bOk = VALID_B.has(tag[1]);
  if (!aOk || !bOk) {
    process.stderr.write(`\nSKIP invalid tag ${tag} for ${rel}\n`);
    skipped++;
    continue;
  }

  process.stdout.write(`\r[${++done}/${files.length}] ${rel.split("/").pop()} (${lines}L, ${tag})           `);

  if (dryRun) { ok++; continue; }

  try {
    const content = fs.readFileSync(filepath, "utf8");
    let entry = await deepseekGenerate(content, rel, basename, lines, tag);

    // Basic validation & repair
    if (!entry.includes("[") || !entry.includes("]: F: ")) {
      // Try to fix: inject proper tag and format
      if (verbose) process.stderr.write(`\n  RAW: ${entry.slice(0, 120)}\n`);
      // Fallback: construct a safe minimal entry
      entry = `${basename}[${tag}]: F: Module ${basename} | R: - | A: - | S: -`;
    }

    // Make sure tag matches
    entry = entry.replace(/\[.\]/, `[${tag}]`);

    if (verbose) process.stderr.write(`\n  -> ${entry.slice(0, 150)}\n`);

    const out = await aociUpdate(rel, sha, entry);
    if (out.includes("Entry operation completed")) {
      ok++;
    } else {
      fail++;
      process.stderr.write(`\nUNEXPECTED ${rel}: ${out.slice(0, 150)}\n`);
    }
  } catch (e) {
    fail++;
    process.stderr.write(`\nFAIL ${rel}: ${e.message.slice(0, 200)}\n`);
  }

  await new Promise(r => setTimeout(r, 100));
}

console.log(`\n\nDone. Success: ${ok}, Failed: ${fail}, Skipped: ${skipped}`);
