/**
 * 运行时读令牌真值。
 *
 * canvas 绘制、导出的单文件 HTML 这类**吃不到 CSS 变量继承**的场合，从这里拿色值——
 * 颜色的唯一事实源仍然是 tokens.css，这里只做读取，不允许出现字面量色值
 * （UI 守门 hex 规则对全仓生效，无基线豁免）。
 */
export function cssToken(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}
