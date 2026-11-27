import { createHash } from "node:crypto";
import { strFromU8, unzipSync } from "fflate";
import { z } from "zod";
import { ProductionVoiceTemplateSchema, type ProductionVoiceRecording } from "@skoob/core";
import { putSourceObject, saveProductionVoiceTemplate } from "@skoob/core/db";
import { ApiError } from "./errors.js";

// Voicebox v1 profile archive: backend/services/export_import.py (MIT).
// Keep the same upload envelope and only inflate referenced audio and metadata.
const uploadBytes = 100 * 1024 * 1024;
const manifestSchema = z.object({ version: z.literal("1.0"), profile: z.object({
  name: z.string().trim().min(1), description: z.string().nullish(), language: z.string().nullish(),
}) });
const sampleSchema = z.record(z.string(), z.string());
const invalid = (message: string) => new ApiError(400, "INVALID_VOICEBOX_PROFILE", message);

function audioType(data: Uint8Array) {
  const header = Buffer.from(data.subarray(0, 12));
  const prefix = header.toString("ascii");
  if (prefix.startsWith("RIFF") && prefix.slice(8, 12) === "WAVE") return "audio/wav";
  if (prefix.startsWith("fLaC")) return "audio/flac";
  if (prefix.startsWith("OggS")) return "audio/ogg";
  if (prefix.slice(4, 8) === "ftyp") return "audio/mp4";
  if (prefix.startsWith("ID3") || header[0] === 255 && (header[1]! & 0xe0) === 0xe0) return "audio/mpeg";
  throw invalid("录音格式无法识别。请选择 WAV、MP3、FLAC、OGG 或 M4A。");
}

export function readVoiceboxProfile(bytes: Uint8Array) {
  try {
    let size = 0;
    const files = unzipSync(bytes, { filter: file => {
      if (!/^(?:manifest\.json|samples\.json|samples\/[^/\\]+)$/u.test(file.name)) return false;
      size += file.originalSize;
      if (size > uploadBytes) throw invalid("解压后的音色档案超过 Voicebox 的 100 MB 导入容量。");
      return true;
    } });
    const manifest = manifestSchema.parse(JSON.parse(strFromU8(files["manifest.json"]!)));
    const mapping = sampleSchema.parse(JSON.parse(strFromU8(files["samples.json"]!)));
    const samples = Object.entries(mapping).map(([name, transcript]) => {
      const data = files[`samples/${name}`];
      if (!data?.length) throw invalid(`档案缺少录音 ${name}。`);
      return { name, transcript, data, contentType: audioType(data) };
    });
    if (!samples.length) throw invalid("该 Voicebox 档案没有参考录音。");
    return { profile: manifest.profile, samples };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw invalid("无法读取 Voicebox 音色档案。请上传 Voicebox 导出的 ZIP。");
  }
}

export async function importVoice(ownerId: string, creatorName: string, file: File, fields: { name?: string; language?: string; transcript?: string }) {
  if (file.size > uploadBytes) throw invalid("音色文件超过 Voicebox 的 100 MB 导入容量。");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const archive = (bytes[0] === 80 && bytes[1] === 75) || /\.zip$/iu.test(file.name);
  const input = archive ? readVoiceboxProfile(bytes) : {
    profile: { name: fields.name?.trim() || file.name.replace(/\.[^.]+$/u, ""), language: fields.language, description: "" },
    samples: [{ name: file.name, data: bytes, transcript: fields.transcript?.trim() ?? "", contentType: audioType(bytes) }],
  };
  const template = ProductionVoiceTemplateSchema.parse({ title: input.profile.name, summary: input.profile.description ?? "",
    language: input.profile.language || "zh", tags: [archive ? "Voicebox" : "参考录音"] });
  const imported: ProductionVoiceRecording[] = [];
  for (const sample of input.samples) {
    const hash = createHash("sha256").update(sample.contentType).update(sample.data).digest("hex");
    const objectKey = `voice-library/${encodeURIComponent(ownerId)}/${hash}/${encodeURIComponent(sample.name)}`;
    await putSourceObject(objectKey, sample.data, sample.contentType);
    imported.push({ source: { kind: "voice_import", name: sample.name }, transcript: sample.transcript, objectKey,
      mediaType: "audio", contentType: sample.contentType, fileName: sample.name, byteSize: sample.data.length,
      durationSeconds: null, sourceLabel: archive ? "Voicebox" : "导入录音" });
  }
  return saveProductionVoiceTemplate({ ownerId, creatorName, template, imported });
}
