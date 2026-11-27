import { expect, it } from "vitest";
import { parseSkillManifest } from "../skills/external-loader.js";
const id = "novel-source-general-8f6389aebfbc90631ff8ed531ecdf40354279330-81d8775bd4ab";
it("loads the existing content-addressed published novel ID without truncating it", () => {
  const md = "---\nid: " + id + "\nkind: novel-source\nname: 母本\ndescription: 已发布拆书产物\n---\n按母本证据创作";
  expect(parseSkillManifest(md, "db").id).toBe(id);
});
