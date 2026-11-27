/** S3/MinIO URLs carry their own expiry; catalogue facts do not expire with them. */
export function signedMediaUrlExpiresAt(value?: string | null): number | undefined {
  if (!value) return undefined;
  try {
    const params = new URL(value, "http://localhost").searchParams;
    const date = params.get("X-Amz-Date"), seconds = params.get("X-Amz-Expires");
    const parts = date?.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
    if (!parts || seconds === null || !/^\d+$/.test(seconds)) return undefined;
    const issued = Date.UTC(+parts[1]!, +parts[2]! - 1, +parts[3]!, +parts[4]!, +parts[5]!, +parts[6]!);
    const expiry = issued + Number(seconds) * 1000;
    return Number.isFinite(expiry) ? expiry : undefined;
  } catch { return undefined; }
}

export function skillPreviewExpiresAt(skill: {
  readonly coverUrl?: string | null;
  readonly presentation?: { readonly media?: readonly { readonly url?: string; readonly posterUrl?: string }[] };
}): number | undefined {
  const dates = [skill.coverUrl, ...(skill.presentation?.media ?? []).flatMap(media => [media.url, media.posterUrl])]
    .map(signedMediaUrlExpiresAt).filter((value): value is number => value !== undefined);
  return dates.length ? Math.min(...dates) : undefined;
}
