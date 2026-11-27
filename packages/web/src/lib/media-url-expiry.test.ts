import { expect, it } from "vitest";
import { signedMediaUrlExpiresAt, skillPreviewExpiresAt } from "./media-url-expiry";

const url = "http://127.0.0.1:9000/case.mp4?X-Amz-Date=20261025T010203Z&X-Amz-Expires=3600&X-Amz-Signature=example";
it("reads the actual signing expiry from S3/MinIO preview URLs", () => {
  expect(signedMediaUrlExpiresAt(url)).toBe(Date.UTC(2026, 9, 25, 2, 2, 3));
  expect(skillPreviewExpiresAt({ coverUrl: url, presentation: { media: [{ url: url.replace("3600", "60") }] } }))
    .toBe(Date.UTC(2026, 9, 25, 1, 3, 3));
});

it("keeps ordinary public images and incomplete signing parameters timeless", () => {
  for (const value of [undefined, null, "/cover.png", "https://cdn.test/case.mp4", url.replace("3600", "bad"), url.replace("20261025T010203Z", "bad")]) {
    expect(signedMediaUrlExpiresAt(value)).toBeUndefined();
  }
  expect(skillPreviewExpiresAt({ presentation: { media: [{ posterUrl: "/poster.png" }] } })).toBeUndefined();
});
