import { parseChapterSkillReference } from "@skoob/engine-contracts";
import { SkillLoader } from "../db/skill-loader.js";
import { requirePool } from "../db/pool.js";
import { currentUserId } from "../llm/credential-port.js";
import type { PromptLibrary, PromptTemplate } from "./prompt-library.js";

/** Materialize only explicitly referenced packages, never the whole skill catalog.
 * This view is request-scoped; private methods are not copied into platform_config. */
export async function withSelectedChapterSkills(library: PromptLibrary, ids: readonly string[]): Promise<PromptLibrary> {
  const templates: PromptTemplate[] = [];
  for (const id of new Set(ids)) {
    const reference = parseChapterSkillReference(id);
    if (!reference) continue;
    const pack = await new SkillLoader(requirePool()).loadInstructions(currentUserId() ?? "", reference.assetId, reference.version);
    templates.push({ id, business: "writing", step: "chapter_write", name: pack.manifest.name,
      description: pack.manifest.description, tags: [], enabled: true, isDefault: false,
      content: [pack.manifest.body, pack.resources.length
        ? `附加资源按需使用 read_skill_resource 读取，传入下列 path；工具已绑定本次 Skill 版本：\n${pack.resources.map(file => file.path).join("\n")}` : ""].filter(Boolean).join("\n\n"),
    });
  }
  const selected = new Set(templates.map(t => t.id));
  return { ...library, templates: [...library.templates.filter(t => !selected.has(t.id)), ...templates] };
}
