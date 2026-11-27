/**
 * 多语言提示词注册表(Locale-aware Prompt Registry) — 引擎模块内 plain TS 移植。
 *
 * 从 skoob-tianyan `src/prompts/index.ts` 提炼:去掉 NestJS,只保留引擎
 * 需要的模块(ner-extractor / ontology / profile-generator / simulation-config)。
 * 查找顺序:先请求的 locale,再英文;均未命中抛出 Error(调用方有内联回退)。
 */
import * as enNerExtractor from "./prompts/locales/en/ner-extractor.js";
import * as enOntology from "./prompts/locales/en/ontology.js";
import * as enProfileGenerator from "./prompts/locales/en/profile-generator.js";
import * as enSimulationConfig from "./prompts/locales/en/simulation-config.js";
import * as zhCnNerExtractor from "./prompts/locales/zh_CN/ner-extractor.js";
import * as zhCnOntology from "./prompts/locales/zh_CN/ontology.js";
import * as zhCnProfileGenerator from "./prompts/locales/zh_CN/profile-generator.js";
import * as zhCnSimulationConfig from "./prompts/locales/zh_CN/simulation-config.js";

export const DEFAULT_LOCALE = "en";
export const SUPPORTED_LOCALES: readonly string[] = ["en", "zh-CN"];

type PromptDict = Record<string, string>;

const LOCALE_MODULES: Record<string, Record<string, PromptDict>> = {
  en: {
    "ner-extractor": enNerExtractor.PROMPTS,
    ontology: enOntology.PROMPTS,
    "profile-generator": enProfileGenerator.PROMPTS,
    "simulation-config": enSimulationConfig.PROMPTS,
  },
  zh_CN: {
    "ner-extractor": zhCnNerExtractor.PROMPTS,
    ontology: zhCnOntology.PROMPTS,
    "profile-generator": zhCnProfileGenerator.PROMPTS,
    "simulation-config": zhCnSimulationConfig.PROMPTS,
  },
};

function localeToDirname(locale: string): string {
  if (locale.includes("-")) {
    return locale.replace(/-/g, "_");
  }
  return locale;
}

/**
 * 模板占位符替换:1:1 复刻 Python `str.format(**kwargs)` 中本仓库用到的子集。
 * `{name}` -> kwargs[name];`{{` -> `{`,`}}` -> `}`。
 */
function formatTemplate(template: string, vars: Record<string, unknown>): string {
  const OPEN = "\u0000";
  const CLOSE = "\u0001";
  let s = template.replace(/\{\{/g, OPEN).replace(/\}\}/g, CLOSE);
  s = s.replace(/\{([^{}]+)\}/g, (match, field: string) => {
    const key = field.trim();
    if (!(key in vars) || vars[key] === undefined || vars[key] === null) {
      throw new Error(`'${key}'`);
    }
    return String(vars[key]);
  });
  s = s.replace(new RegExp(OPEN, "g"), "{").replace(new RegExp(CLOSE, "g"), "}");
  return s;
}

export class PromptRegistry {
  private readonly cache = new Map<string, PromptDict>();

  private loadModule(locale: string, module: string): PromptDict {
    const cacheKey = `${locale}::${module}`;
    const cached = this.cache.get(cacheKey);
    if (cached) {
      return cached;
    }
    const dirname = localeToDirname(locale);
    const dict = LOCALE_MODULES[dirname]?.[module] ?? {};
    this.cache.set(cacheKey, dict);
    return dict;
  }

  availableLocales(): string[] {
    return [...SUPPORTED_LOCALES];
  }

  getPrompt(
    key: string,
    locale: string = DEFAULT_LOCALE,
    vars?: Record<string, unknown>,
  ): string {
    if (!key.includes(".")) {
      throw new Error(`Prompt key must be 'module.name', got '${key}'`);
    }
    const dotIdx = key.indexOf(".");
    const module = key.substring(0, dotIdx);
    const name = key.substring(dotIdx + 1);
    const localeNorm = locale || DEFAULT_LOCALE;

    let template: string | undefined;
    if (localeNorm !== DEFAULT_LOCALE) {
      template = this.loadModule(localeNorm, module)[name];
    }
    if (template === undefined) {
      template = this.loadModule(DEFAULT_LOCALE, module)[name];
    }
    if (template === undefined) {
      throw new Error(
        `Prompt '${key}' not found in locale '${localeNorm}' or default`,
      );
    }

    if (!vars || Object.keys(vars).length === 0) {
      return template;
    }
    try {
      return formatTemplate(template, vars);
    } catch (e) {
      throw new Error(
        `Missing placeholder ${(e as Error).message} for prompt '${key}'`,
      );
    }
  }

  listKeys(locale: string = DEFAULT_LOCALE): string[] {
    const dirname = localeToDirname(locale);
    const modules = LOCALE_MODULES[dirname] ?? {};
    const keys: string[] = [];
    for (const module of Object.keys(modules)) {
      for (const name of Object.keys(modules[module])) {
        keys.push(`${module}.${name}`);
      }
    }
    return keys;
  }
}
