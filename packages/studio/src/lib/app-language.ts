// 全局应用语言：非 React 模块（store slice、parts-builder、error-copy 等）无法用
// useI18n hook，从这里读取。App.tsx 在项目配置加载/切换语言时调用 setAppLanguage 同步。
export type AppLanguage = "zh" | "en";

let current: AppLanguage = "zh";

export function setAppLanguage(lang: AppLanguage): void {
  current = lang;
}

export function getAppLanguage(): AppLanguage {
  return current;
}

/** 内联双语：tr("中文", "English")。默认中文，保持既有测试与默认体验不变。 */
export function tr(zh: string, en: string): string {
  return current === "en" ? en : zh;
}

/** 品牌名：中文"焚诀"，英文"Skoob"。 */
export function brandName(): string {
  return tr("焚诀", "Skoob");
}

/** 品牌全称：中文"焚诀 Studio"，英文"Skoob Studio"。 */
export function brandFull(): string {
  return tr("焚诀 Studio", "Skoob Studio");
}
