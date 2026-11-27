import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { isRentalVideoService, primaryRentalVideoService, type RentalVideoPaths } from "@skoob/core/llm/rental-video-service";
import { readUserModelConfig, resolveApiKey, type ServiceEntry } from "@skoob/core/db";
import { isPublicAddress } from "./native-web/network.js";
import { ApiError } from "./errors.js";
import { LOCAL_VOICES, localVoiceAvailable } from "./local-voice.js";

export const localH3Service = primaryRentalVideoService;
export const localH3Model = "minimax-h3-ref2v";
export const localH3Label = "MiniMax H3 · 租用 GPU";
export const localH3DefaultBaseUrl = "http://127.0.0.1:6006";
const runner = fileURLToPath(new URL("../../../../scripts/production-h3-candidate.py", import.meta.url));
const dimensions = z.tuple([z.number().int().positive(), z.number().int().positive()]);
const profileSchema = z.object({
  spool: z.string().min(1),
  model: z.object({ checkpoint: z.string(), lora: z.string(), steps: z.number().int().positive() }),
  defaultResolution: z.string(), fallbackResolution: z.string(),
  aspectRatios: z.record(z.record(dimensions)), durationRange: z.object({ min: z.number().positive(), max: z.number().positive() }),
});

export function configuredLocalH3Services(services: readonly ServiceEntry[]) {
  return services.filter(service => isRentalVideoService(service.service) && (service.sshEndpoint || service.runtimeProfilePath));
}

export async function readLocalH3Profile(path: string) {
  return profileSchema.parse(JSON.parse(await readFile(path, "utf8")));
}

export function localH3BaseUrl(value: string): string {
  let endpoint: URL | undefined;
  try { endpoint = new URL(value); } catch { /* reported as an invalid connection address below */ }
  if (!endpoint || !["http:", "https:"].includes(endpoint.protocol)
    || !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new ApiError(400, "PRODUCTION_LOCAL_H3_BASE_URL", "请填写 GPU 机器上的 ComfyUI 本机 HTTP(S) 地址。");
  }
  return endpoint.href.replace(/\/+$/u, "");
}

export const rentalVideoForm = z.object({
  service: z.string().refine(isRentalVideoService),
  name: z.string().trim().min(1),
  baseUrl: z.string().trim().min(1),
  sshEndpoint: z.string().trim().min(1),
  rentalPaths: z.object({
    workerDir: z.string().trim().startsWith("/").optional(),
    comfyDir: z.string().trim().startsWith("/").optional(),
    python: z.string().trim().min(1).optional(),
  }).optional(),
  sshCredential: z.string().trim().min(1).optional(),
});

export function rentalSshEndpoint(value: string) {
  let endpoint: URL | undefined;
  try { endpoint = new URL(value); } catch { /* rendered below */ }
  if (!endpoint || endpoint.protocol !== "ssh:" || !endpoint.hostname
    || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(endpoint.username) || endpoint.password
    || !["", "/"].includes(endpoint.pathname) || endpoint.search || endpoint.hash) {
    throw new ApiError(400, "PRODUCTION_RENTAL_SSH", "SSH 地址格式为 ssh://用户名@主机:端口。");
  }
  return `ssh://${endpoint.username}@${endpoint.hostname}:${endpoint.port || 22}`;
}

function rentalProfile(ownerId: string, service: string, paths?: RentalVideoPaths) {
  const workerDir = paths?.workerDir ?? "/root/skoob-h3/worker";
  const comfyDir = paths?.comfyDir ?? "/root/ComfyUI";
  const location = createHash("sha256").update(ownerId + ":" + service).digest("hex");
  return {
    spool: join(process.env.SKOOB_DATA_DIR || tmpdir(), "rental-video", location),
    workerDir, remoteRoot: workerDir + "/jobs", workflow: workerDir + "/workflow.json",
    inputDir: comfyDir + "/input", outputDir: comfyDir + "/output", python: paths?.python ?? "python3",
    model: { checkpoint: "minimax_h3_ref2va_pruned_int8_convrot.safetensors", lora: "minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors", steps: 4 },
    defaultResolution: "1080p", fallbackResolution: "720p", durationRange: { min: 5, max: 15 },
    aspectRatios: { "16:9": { "1080p": [1920, 1088], "720p": [1280, 736] }, "9:16": { "1080p": [1088, 1920], "720p": [736, 1280] } },
  };
}

async function withRentalProfile<T>(
  ownerId: string, service: string, entry: { sshEndpoint: string; rentalPaths?: RentalVideoPaths },
  credential: string | null, run: (path: string) => Promise<T>,
) {
  const profile = rentalProfile(ownerId, service, entry.rentalPaths);
  const directory = await mkdtemp(join(tmpdir(), "skoob-rental-video-"));
  try {
    const endpoint = new URL(rentalSshEndpoint(entry.sshEndpoint));
    let ssh;
    if (credential) {
      const hostname = endpoint.hostname.replace(/^\[|\]$/g, "");
      const addresses = await lookup(hostname, { all: true }).catch(() => []);
      if (!addresses.length || addresses.some(item => !isPublicAddress(item.address))) {
        throw new ApiError(400, "PRODUCTION_RENTAL_SSH", "SSH 主机无法解析为可访问的公网地址。");
      }
      await mkdir(profile.spool, { recursive: true, mode: 0o700 });
      ssh = { host: addresses[0]!.address, alias: hostname, port: endpoint.port, user: endpoint.username,
        credential, knownHosts: join(profile.spool, "known_hosts") };
    }
    const path = join(directory, "profile.json");
    await writeFile(path, JSON.stringify({ ...profile, managed: true, ssh }), { mode: 0o600 });
    return await run(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function configuration(ownerId: string, service: string) {
  const entry = configuredLocalH3Services((await readUserModelConfig(ownerId)).services).find(item => item.service === service);
  const path = entry?.runtimeProfilePath;
  if (entry?.sshEndpoint) return {
    entry, selected: profileSchema.parse(rentalProfile(ownerId, service, entry.rentalPaths)), label: entry.name ?? localH3Label,
    baseUrl: localH3BaseUrl(entry.baseUrl ?? localH3DefaultBaseUrl),
  };
  if (!path) throw new ApiError(409, "PRODUCTION_LOCAL_H3_UNAVAILABLE", "当前账号的模型配置未登记 MiniMax H3 的执行机器。");
  const selected = await readLocalH3Profile(path).catch(() => {
    throw new ApiError(409, "PRODUCTION_LOCAL_H3_UNAVAILABLE", "当前账号的 MiniMax H3 执行机器配置无法读取。");
  });
  return { entry, path, selected, label: entry?.name ?? localH3Label, baseUrl: localH3BaseUrl(entry?.baseUrl ?? localH3DefaultBaseUrl) };
}

export async function localH3Catalog(ownerId: string, service: string = localH3Service) {
  const { label, selected } = await configuration(ownerId, service);
  const model = { id: localH3Model, label, protocol: localH3Service, supportsReferenceImage: true,
    durationRange: selected.durationRange, resolutions: [...new Set(Object.values(selected.aspectRatios).flatMap(Object.keys))],
    referenceAspectRatio: "requested" as const, generationModes: ["text", "reference"], aspectRatios: Object.keys(selected.aspectRatios) } as const;
  return { service, models: [model], unsupportedModels: [], defaultResolution: selected.defaultResolution,
    fallbackResolution: selected.fallbackResolution, nativeDimensions: selected.aspectRatios,
    dialogueGuideVoices: localVoiceAvailable() ? LOCAL_VOICES.map(({ id, label }) => ({ id, label })) : [] };
}

export async function testLocalH3Connection(ownerId: string, service: string, value?: string, draft?: z.infer<typeof rentalVideoForm>) {
  const config = draft ? { baseUrl: draft.baseUrl, label: draft.name, entry: draft, path: undefined } : await configuration(ownerId, service);
  const baseUrl = localH3BaseUrl(value ?? config.baseUrl);
  const probe = (path: string) => new Promise<void>((resolve, reject) => {
    execFile("python3", ["-B", runner, path, "probe", "--api", baseUrl], { timeout: 15_000 }, (error, stdout, stderr) => {
      if (!error) return resolve();
      const message = ["Connection refused", "Connection timed out", "Permission denied", "Host key verification failed",
        "ComfyUI API unavailable", "H3 workflow.json unavailable", "Remote Python unavailable"].find(text => stderr.includes(text));
      let detectedBaseUrl: string | undefined;
      if (message === "Connection refused" && stdout.trim()) {
        try {
          const port = z.number().int().min(1).max(65535).parse(JSON.parse(stdout).observedComfyPort);
          const detected = new URL(baseUrl);
          detected.port = String(port);
          detectedBaseUrl = localH3BaseUrl(detected.href);
        } catch { /* The SSH error remains authoritative without a verified ComfyUI response. */ }
      }
      reject(new ApiError(503, "PRODUCTION_LOCAL_H3_UNAVAILABLE",
        detectedBaseUrl ? `${message}（${baseUrl}）。该租机上运行的 ComfyUI 已在 ${detectedBaseUrl} 响应。` : message ?? "无法通过 SSH 验证 ComfyUI。",
        { configuredBaseUrl: baseUrl, ...(detectedBaseUrl ? { detectedBaseUrl } : {}) }));
    });
  });
  const endpoint = config.entry?.sshEndpoint;
  if (endpoint) {
    const credential = draft?.sshCredential ?? await resolveApiKey(ownerId, service);
    if (!credential) throw new ApiError(400, "PRODUCTION_RENTAL_SSH", "请输入 SSH 密码或私钥。");
    await withRentalProfile(ownerId, service, { sshEndpoint: endpoint, rentalPaths: config.entry?.rentalPaths }, credential, probe);
  } else if (config.path) await probe(config.path);
  return { baseUrl, id: localH3Model, name: config.label };
}
