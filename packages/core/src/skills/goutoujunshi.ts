import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";
import { readCapabilityFiles, upsertCapability } from "../db/capability-store.js";
import { queryStrict } from "../db/pool.js";
import { validateSkillPackage } from "./skill-package.js";

export async function readGoutoujunshiPackage() {
  const root = fileURLToPath(new URL("../agents/skills/goutoujunshi/", import.meta.url));
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = await Promise.all(entries.filter(entry => entry.isFile()).map(async entry => ({
    path: relative(root, join(entry.parentPath, entry.name)).replaceAll("\\", "/"),
    content: await readFile(join(entry.parentPath, entry.name), "utf8"),
  })));
  const upstream = JSON.parse(files.find(file => file.path === "upstream.json")!.content);
  for (const original of upstream.files) {
    const file = files.find(file => file.path === original.path);
    if (!file || createHash("sha256").update(file.content).digest("hex") !== original.sha256) throw new Error(`原版军师资源损坏：${original.path}`);
  }
  const pack = validateSkillPackage({ files });
  if (!pack.valid) throw new Error(pack.issues.map(issue => `${issue.path}: ${issue.message}`).join("；"));
  return pack;
}

/** 沿用平台 strategist-romance 的数字 ID，内容未变时不制造新版本。 */
export async function installGoutoujunshiPackage() {
  const pack = await readGoutoujunshiPackage();
  const assets = await queryStrict<{ id: string }>("SELECT id::text FROM asset WHERE type='skill' AND slug='strategist-romance' AND creator_user_id IS NULL", []);
  if (assets.length > 1) throw new Error("平台狗头军师身份冲突");
  const current = assets[0] ? await readCapabilityFiles(assets[0].id) : [];
  if (current?.length === pack.files.length && pack.files.every(file => current.some(old => old.path === file.path && old.content === file.content))) return false;
  const id = await upsertCapability({ type: "skill", id: "strategist-romance", title: "狗头军师", catalogGroup: "strategist",
    summary: "完整恋爱军师：关系咨询、情绪支持、聊天材料分析、策略选择、回复草稿与可撤销关系档案。", files: pack.files });
  if (!id) throw new Error("原版军师资源未入库");
  return true;
}
