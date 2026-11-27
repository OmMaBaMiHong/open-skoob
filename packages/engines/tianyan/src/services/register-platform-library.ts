/**
 * 官方内容平台库注册(模板沉淀,2026-08-20 定案)。
 *
 * 使命:把官方内容以「官网资产」形态沉淀进图谱——前端按官网/本地规范展示:
 * 浏览公开、使用/下载会员、支持用户上传得积分与自定义(各 Tab 已具备)。
 *
 * 两类动作:
 * 1. official-content/templates 流派模板 → graph-only Genre 节点
 *    (name=manifest id、zhName=manifest name、file_path 留空):
 *    任何端的本地流派文件都不含它们 → 出现在「官网流派」下载区(会员);
 * 2. 内置官方资产升级:Setting(builtin/genre)与 AgentTemplate(builtin) → source="platform",
 *    使官方设定/分类模板在线上展示为官网资产(守卫:manual/user/deconstruction 不动)。
 *
 * 开关:SKOOB_SEED_PLATFORM_LIBRARY=1(线上部署开;本地开发关,保持本地内置免费直用)。
 * 幂等:MERGE 键复用、升级按 source 白名单,重复执行无副作用。
 */
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { GraphBuilderService } from "./graph-builder.js";

export interface PlatformLibrarySeedResult {
  /** official-content 流派模板注册数。 */
  readonly genres: number;
  /** 升级为 platform 的 Setting 数。 */
  readonly settings: number;
  /** 升级为 platform 的 AgentTemplate 数。 */
  readonly templates: number;
}

interface TemplateManifest {
  readonly id?: string;
  readonly name?: string;
  readonly files?: ReadonlyArray<string>;
}

export async function registerPlatformLibrary(options: {
  readonly graphBuilder: GraphBuilderService;
  /** official-content 根目录(其下 templates 各流派目录);缺省跳过流派模板注册。 */
  readonly contentRoot?: string;
}): Promise<PlatformLibrarySeedResult> {
  const { graphBuilder, contentRoot } = options;

  // 1) official-content 流派模板 → graph-only Genre 节点(官网流派下载区)。
  let genres = 0;
  if (contentRoot) {
    const templatesRoot = join(contentRoot, "templates");
    const dirs = await readdir(templatesRoot, { withFileTypes: true }).catch(() => []);
    for (const dir of dirs.filter((entry) => entry.isDirectory())) {
      try {
        const manifestRaw = await readFile(join(templatesRoot, dir.name, "manifest.json"), "utf-8");
        const manifest = JSON.parse(manifestRaw) as TemplateManifest;
        if (!manifest.id) continue;
        const file = (manifest.files ?? [])[0];
        if (!file) continue;
        const content = await readFile(join(templatesRoot, dir.name, "content", file), "utf-8");
        if (content.trim().length < 20) continue;
        // md 头部 YAML frontmatter 的 name 是中文名(如「末世生存」),优先作 zhName。
        const frontmatterName = /^name:\s*(.+)$/mu.exec(content.slice(0, 400))?.[1]?.trim();
        await graphBuilder.setGenre({
          name: manifest.id,
          zhName: frontmatterName || manifest.name || manifest.id,
          content,
          // 官网流派 = 仅图谱资产,不挂本地文件路径(区别于随包内置流派)。
          filePath: "",
        });
        genres += 1;
      } catch {
        // 单个模板损坏不阻塞整体沉淀。
      }
    }
  }

  // 2) 内置官方资产 → platform(守卫用户数据,幂等)。
  const upgraded = await graphBuilder.upgradeOfficialAssetsToPlatform();

  return { genres, settings: upgraded.settings, templates: upgraded.templates };
}
