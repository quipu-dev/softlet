/**
 * The attachment store: bytes that the model has seen, frozen at the moment
 * they were admitted.
 *
 * A path is not a durable reference — the file behind it can change, move or
 * disappear, and a transcript that says "look at img.png" would then reconstruct
 * a different past on every request. An admitted image is content-addressed and
 * immutable, so "what the model saw" is a function of the session log alone.
 *
 * Normalization happens here, once, at admission. Nothing on the read path
 * re-encodes: a later encoder version must not rewrite an object that history
 * already points at, or every request after that point would lose its cached
 * prefix.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, mkdirSync, writeFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import sharp, { type OutputInfo } from "sharp";
import type { ImageRef } from "@softlet/planner";

/** Source limits, checked before decoding so a decompression bomb is refused. */
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
const MAX_PIXELS = 64_000_000;
const MAX_SOURCE_EDGE = 65_535;
/** Stored limits: what a request may carry, once, forever. */
const TARGET_EDGE = 2048;
const TARGET_BYTES = 2 * 1024 * 1024;

const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;

export type AdmitInput = { data: Buffer; name?: string };

export type AttachmentStore = {
  /** Validate, normalize, and store one image; returns its durable reference. */
  admit(input: AdmitInput): Promise<ImageRef>;
  /** Read the exact bytes a reference names. Never re-encodes. */
  read(ref: Pick<ImageRef, "id">): Buffer;
  /** Absolute path of the stored object, for `/api/attachment`. */
  pathOf(id: string): string;
  /** Media type of a stored object, sniffed from its bytes. */
  mediaTypeOf(id: string): string;
  /** Reference for an object already in the store, re-derived from its bytes. */
  describe(id: string): Promise<ImageRef>;
  has(id: string): boolean;
};

export function createAttachmentStore(root: string): AttachmentStore {
  const directory = join(root, "attachments", "v1");

  function pathOf(id: string): string {
    if (!IMAGE_ID.test(id)) throw new Error("bad_attachment_id");
    return join(directory, id.slice("sha256:".length));
  }

  async function admit(input: AdmitInput): Promise<ImageRef> {
    const data = input.data;
    if (data.length === 0) throw new Error("empty_image");
    if (data.length > MAX_SOURCE_BYTES) throw new Error("image_too_large");
    if (mediaTypeOfBuffer(data) === undefined) throw new Error("unsupported_image");

    const encoded = await normalize(data);
    const id = `sha256:${createHash("sha256").update(encoded.data).digest("hex")}`;
    mkdirSync(directory, { recursive: true });
    const target = pathOf(id);
    if (!existsSync(target)) {
      // Write beside the object and rename: a reader never sees a half file.
      const temporary = join(directory, `.tmp-${randomUUID()}`);
      try {
        writeFileSync(temporary, encoded.data);
        renameSync(temporary, target);
      } catch (error) {
        rmSync(temporary, { force: true });
        throw error;
      }
    }
    return {
      id,
      mediaType: encoded.mediaType,
      bytes: encoded.data.length,
      width: encoded.width,
      height: encoded.height,
      ...(input.name === undefined || input.name === "" ? {} : { name: input.name })
    };
  }

  function read(ref: Pick<ImageRef, "id">): Buffer {
    return readFileSync(pathOf(ref.id));
  }

  function mediaTypeOf(id: string): string {
    return mediaTypeOfBuffer(readFileSync(pathOf(id))) ?? "application/octet-stream";
  }

  async function describe(id: string): Promise<ImageRef> {
    const data = readFileSync(pathOf(id));
    const mediaType = mediaTypeOfBuffer(data);
    if (mediaType === undefined) throw new Error("unsupported_image");
    const metadata = await sharp(data, { limitInputPixels: MAX_PIXELS, failOn: "error" }).metadata();
    if (metadata.width === undefined || metadata.height === undefined) throw new Error("bad_image");
    return { id, mediaType, bytes: data.length, width: metadata.width, height: metadata.height };
  }

  function has(id: string): boolean {
    try {
      return statSync(pathOf(id)).isFile();
    } catch {
      // A malformed id is simply not in the store.
      return false;
    }
  }

  return { admit, read, pathOf, mediaTypeOf, describe, has };
}

/**
 * EXIF orientation, downscale, strip metadata, encode.
 *
 * The attempt order favours screenshots: lossless WebP keeps text edges, and a
 * lossy fallback only runs when the lossless bytes exceed the budget. Every
 * parameter is fixed, so the same input yields the same bytes.
 */
async function normalize(source: Buffer): Promise<{
  data: Buffer;
  mediaType: string;
  width: number;
  height: number;
}> {
  const image = sharp(source, { limitInputPixels: MAX_PIXELS, failOn: "error" });
  const metadata = await image.metadata();
  if (metadata.width === undefined || metadata.height === undefined) throw new Error("bad_image");
  if (metadata.width > MAX_SOURCE_EDGE || metadata.height > MAX_SOURCE_EDGE) throw new Error("image_too_large");

  const base = image
    .rotate()
    .resize({ width: TARGET_EDGE, height: TARGET_EDGE, fit: "inside", withoutEnlargement: true });

  const attempts: Array<() => Promise<{ data: Buffer; info: OutputInfo }>> = [
    () => base.clone().webp({ lossless: true, effort: 4 }).toBuffer({ resolveWithObject: true }),
    () => base.clone().webp({ quality: 90, effort: 4 }).toBuffer({ resolveWithObject: true }),
    () =>
      base
        .clone()
        .flatten({ background: "#ffffff" })
        .jpeg({ quality: 85, mozjpeg: true })
        .toBuffer({ resolveWithObject: true })
  ];

  let smallest: { data: Buffer; mediaType: string; width: number; height: number } | undefined;
  for (const attempt of attempts) {
    const { data, info } = await attempt();
    const candidate = {
      data,
      mediaType: info.format === "jpeg" ? "image/jpeg" : `image/${info.format}`,
      width: info.width,
      height: info.height
    };
    if (data.length <= TARGET_BYTES) return candidate;
    if (smallest === undefined || data.length < smallest.data.length) smallest = candidate;
  }
  if (smallest === undefined) throw new Error("bad_image");
  return smallest;
}

/** Provider-accepted formats, judged by the bytes rather than the file name. */
export function mediaTypeOfBuffer(data: Buffer): string | undefined {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length >= 6 && (data.subarray(0, 6).toString("ascii") === "GIF87a" || data.subarray(0, 6).toString("ascii") === "GIF89a")) {
    return "image/gif";
  }
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString("ascii") === "RIFF" &&
    data.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return undefined;
}
