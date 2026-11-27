import { afterEach, expect, it, vi } from "vitest";
import { openSecret, sealSecret } from "@skoob/core/db";
import { execFileSync, spawnSync } from "node:child_process";
import { prepareLocalEncryption } from "./local-runtime.js";

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFileSync: vi.fn(), spawnSync: vi.fn(),
}));

afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });
const read = vi.mocked(execFileSync);
const write = vi.mocked(spawnSync);
const key = Buffer.alloc(32, 17).toString("base64");

it("已有部署密钥保持不变，不访问系统钥匙串", () => {
  vi.stubEnv("SKOOB_SECRET_KEY", "existing-key");
  prepareLocalEncryption("/data/client");
  expect(process.env.SKOOB_SECRET_KEY).toBe("existing-key");
  expect(read).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it.runIf(process.platform === "darwin")("重启复用钥匙串密钥，旧 API Key 密文仍能解开", () => {
  vi.stubEnv("SKOOB_SECRET_KEY", "");
  read.mockReturnValue(key);
  prepareLocalEncryption("/data/client");
  const sealed = sealSecret("test-api-key");
  process.env.SKOOB_SECRET_KEY = "";
  prepareLocalEncryption("/data/client");
  expect(openSecret(sealed)).toBe("test-api-key");
  expect(write).not.toHaveBeenCalled();
});

it.runIf(process.platform === "darwin")("新安装独立生成密钥，写入走 stdin，不进入 argv 或覆盖已有记录", () => {
  vi.stubEnv("SKOOB_SECRET_KEY", "");
  read.mockImplementationOnce(() => { throw Object.assign(new Error("missing"), { status: 44 }); });
  read.mockReturnValueOnce(key);
  write.mockReturnValue({ status: 0 } as ReturnType<typeof spawnSync>);
  prepareLocalEncryption("/data/new-client");
  const [command, args, options] = write.mock.calls[0]!;
  expect(command).toBe("/usr/bin/security");
  expect(args).toEqual(["-i"]);
  const input = String(options?.input);
  const generated = input.match(/ -w (\S+)\n/)![1]!;
  expect(Buffer.from(generated, "base64")).toHaveLength(32);
  expect(input).not.toContain(" -U");
  expect(input).not.toContain(" -A");
  expect(process.env.SKOOB_SECRET_KEY).toBe(key);
});

it.runIf(process.platform === "darwin")("钥匙串不可读时不新建替代密钥，也不把子进程敏感输出带进错误", () => {
  vi.stubEnv("SKOOB_SECRET_KEY", "");
  read.mockImplementation(() => { throw Object.assign(new Error("private-output"), { status: 36 }); });
  expect(() => prepareLocalEncryption("/data/client")).toThrow("请确认 macOS 登录钥匙串已解锁");
  expect(write).not.toHaveBeenCalled();
  expect(process.env.SKOOB_SECRET_KEY).toBe("");
});
