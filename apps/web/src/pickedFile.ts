import { t as tr } from "./i18n";
import type { ArtifactRef } from "./types/klanker";

/** Up to here the files of a message travel inside it. The rest is sent
 *  ahead as it is, so size does not matter. */
export const INLINE_BYTES = 8 * 1024 * 1024;
// Safari on phones cannot draw larger canvases than about 16 megapixels.
const MAX_EDGE = 4096;

export function isHeic(file: { name: string; type: string }): boolean {
  return /^image\/hei[cf]/i.test(file.type) || /\.hei[cf]$/i.test(file.name);
}

/** iPhones save photos as HEIC, which no model reads. Safari can decode it. */
async function heicToJpeg(file: File): Promise<File> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const scale = Math.min(1, MAX_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("no canvas");
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", 0.9));
    if (!blob) throw new Error("no image data");
    return new File([blob], file.name.replace(/\.hei[cf]$/i, "") + ".jpg", { type: "image/jpeg" });
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** The file as it can be sent, or the reason why it cannot. */
export async function sendableFile(
  file: File,
  toJpeg: (file: File) => Promise<File> = heicToJpeg,
): Promise<{ file: File } | { problem: string }> {
  let out = file;
  if (isHeic(file)) {
    try {
      out = await toJpeg(file);
    } catch {
      return { problem: `${file.name}: ${tr("This browser cannot open HEIC photos. Send it as JPEG.")}` };
    }
  }
  return { file: out };
}

/** What the composer holds: small files as base64, large ones as the file. */
export interface OutAttachment {
  data?: string;
  file?: File;
  mime?: string;
  name?: string;
}

/** What a message carries: the bytes, or the name of a file sent ahead. */
export interface SentAttachment {
  data?: string;
  artifact?: string;
  sha256?: string;
  mime?: string;
  name?: string;
}

/** True when `size` more bytes no longer fit into the message itself. */
export function sendAhead(size: number, held: readonly OutAttachment[]): boolean {
  const inline = held.reduce((sum, f) => sum + (f.data?.length ?? 0) * 0.75, 0);
  return inline + size > INLINE_BYTES;
}

/** A file did not arrive, so the message was not sent. */
export class UploadError extends Error {}

/** Sends the large files, one after the other, and names them in the message. */
export async function sendFilesAhead(
  held: readonly OutAttachment[],
  upload: (file: File) => Promise<ArtifactRef>,
): Promise<SentAttachment[]> {
  const out: SentAttachment[] = [];
  for (const { file, ...rest } of held) {
    if (!file) {
      out.push(rest);
      continue;
    }
    const ref = await upload(file);
    out.push({ artifact: ref.id, sha256: ref.sha256, name: ref.name, mime: ref.mime });
  }
  return out;
}
