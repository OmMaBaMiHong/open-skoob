/**
 * 守卫：署名与计量的身份只能来自**请求**，不能来自请求体。
 *
 * 贡献是要记分成的，用量是要算账的。让请求体决定「这算谁的」，等于谁都能
 * 把勘误记到别人名下、把用量刷到别人头上——而且事后从数据上完全看不出来。
 *
 * 盯的是约束本身而不是某个行为：新加一条路由时最容易犯的就是「顺手从 body
 * 里取个 userId」。
 */
import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

/** 从请求体里取身份的写法。 */
const FROM_BODY = /body\.(contributor|userId|uploadedBy|creatorUserId|ownerUserId)\b/u;

const FILES = ["tianwang-library.ts", "server.ts", "credential-routes.ts", "cover-routes.ts"];

describe("署名身份不从请求体来", () => {
  for (const file of FILES) {
    it(`${file} 里不出现 body.<身份字段>`, async () => {
      const source = await readFile(join(here, file), "utf-8");
      const offending = source
        .split("\n")
        .map((line, i) => [i + 1, line] as const)
        .filter(([, line]) => FROM_BODY.test(line) && !line.trimStart().startsWith("//")
          && !line.trimStart().startsWith("*"));
      expect(
        offending.map(([n, line]) => `${file}:${n} ${line.trim()}`),
        "身份要用 identityOf(c)，请求体里的一律忽略",
      ).toEqual([]);
    });
  }
});
