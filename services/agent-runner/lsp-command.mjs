import { runLsp } from "./lsp-client.mjs";

const controller = new AbortController();
process.once("SIGTERM", () => controller.abort(new Error("LSP_CANCELLED")));
process.once("SIGINT", () => controller.abort(new Error("LSP_CANCELLED")));
try {
  const encoded = process.argv[2];
  if (!encoded || encoded.length > 12000 || !/^[A-Za-z0-9+/]+=*$/.test(encoded)) throw new Error("LSP_INVALID_INPUT");
  const input = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  const result = await runLsp({ root: process.cwd(), input, signal: controller.signal });
  console.log(JSON.stringify({ status: "succeeded", ...result }));
} catch (error) {
  console.log(JSON.stringify({ status: "failed", code: error.code ?? "LSP_FAILED", message: error.message }));
  process.exitCode = 1;
}
