import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import sharp from "sharp";
import { createAttachmentStore } from "./attachments.js";

let root: string | undefined;

function store() {
  root = mkdtempSync(join(tmpdir(), "cell-attachments-"));
  return createAttachmentStore(root);
}

async function png(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 30, g: 60, b: 90 } } })
    .png()
    .toBuffer();
}

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe("attachment store", () => {
  it("admits a picture as a content-addressed, normalized object", async () => {
    const attachments = store();
    const ref = await attachments.admit({ data: await png(64, 32), name: "dot.png" });
    expect(ref.id).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(ref.mediaType).toBe("image/webp");
    expect(ref.width).toBe(64);
    expect(ref.height).toBe(32);
    expect(ref.bytes).toBeGreaterThan(0);
    expect(ref.name).toBe("dot.png");
    expect(attachments.has(ref.id)).toBe(true);
    expect(attachments.read({ id: ref.id }).length).toBe(ref.bytes);
    expect(attachments.mediaTypeOf(ref.id)).toBe("image/webp");
  });

  it("stores identical bytes once, whatever the display name", async () => {
    const attachments = store();
    const bytes = await png(8, 8);
    const first = await attachments.admit({ data: bytes, name: "a.png" });
    const second = await attachments.admit({ data: bytes, name: "b.png" });
    expect(second.id).toBe(first.id);
    expect(readdirSync(join(root ?? "", "attachments", "v1"))).toHaveLength(1);
  });

  it("downscales the long edge and keeps the aspect ratio", async () => {
    const attachments = store();
    const ref = await attachments.admit({ data: await png(3000, 1000) });
    expect(ref.width).toBe(2048);
    expect(ref.height).toBe(683);
  });

  it("applies EXIF orientation before sizing", async () => {
    const attachments = store();
    const rotated = await sharp({ create: { width: 40, height: 20, channels: 3, background: "#123456" } })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const ref = await attachments.admit({ data: rotated });
    expect(ref.width).toBe(20);
    expect(ref.height).toBe(40);
  });

  it("refuses bytes that are not a supported image", async () => {
    const attachments = store();
    await expect(attachments.admit({ data: Buffer.from("not an image") })).rejects.toThrow("unsupported_image");
    await expect(attachments.admit({ data: Buffer.alloc(0) })).rejects.toThrow("empty_image");
  });

  it("describes an object already in the store", async () => {
    const attachments = store();
    const ref = await attachments.admit({ data: await png(5, 7) });
    const described = await attachments.describe(ref.id);
    expect(described).toMatchObject({ id: ref.id, mediaType: "image/webp", width: 5, height: 7 });
  });

  it("serves only well-formed ids", async () => {
    const attachments = store();
    expect(() => attachments.pathOf("sha256:../../etc/passwd")).toThrow("bad_attachment_id");
    expect(attachments.has("sha256:../../etc/passwd")).toBe(false);
    expect(attachments.has("not-an-id")).toBe(false);
  });
});
