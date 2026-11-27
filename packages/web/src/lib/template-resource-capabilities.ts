import type { CapabilityRef } from "./api";
import type { Summoned } from "../types/composer";

export function templateResourceCapability(assetId: string, version: number): CapabilityRef {
  return {
    kind: "template-resource",
    id: `template-resource:${encodeURIComponent(assetId)}:${version}`,
  };
}

export function addTemplateResourceCapability(summoned: Summoned, ref: CapabilityRef, label: string): Summoned {
  if (summoned.caps.some(cap => cap.ref.kind === ref.kind && cap.ref.id === ref.id)) return summoned;
  return { ...summoned, caps: [...summoned.caps, { ref, label }] };
}

export function removeCapability(summoned: Summoned, ref: CapabilityRef): Summoned {
  return {
    ...summoned,
    caps: summoned.caps.filter(cap => cap.ref.kind !== ref.kind || cap.ref.id !== ref.id),
  };
}

export function hasTemplateResourceCapability(summoned: Summoned): boolean {
  return summoned.caps.some(cap => cap.ref.kind === "template-resource");
}

export function restoreTemplateResourceCapabilities(
  initialCaps: ReadonlyArray<{ kind: string; id: string; label?: string }>,
  existingCaps: Summoned["caps"],
): Summoned["caps"] {
  const existing = new Set(existingCaps.map(cap => `${cap.ref.kind}:${cap.ref.id}`));
  return initialCaps
    .filter(cap => cap.kind === "template-resource" && !existing.has(`${cap.kind}:${cap.id}`))
    .map(cap => ({
      ref: { kind: "template-resource", id: cap.id },
      label: cap.label?.trim() || templateResourceFallbackLabel(cap.id),
    }));
}

function templateResourceFallbackLabel(id: string): string {
  const version = id.match(/^template-resource:.*:(\d+)$/)?.[1];
  return version ? `模板资源 · v${version}` : "模板资源";
}
