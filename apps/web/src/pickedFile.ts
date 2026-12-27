import { t as tr } from "./i18n";

/** The relay refuses more; saying so here saves the upload. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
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
  if (out.size > MAX_FILE_BYTES) return { problem: `${file.name}: ${tr("Larger than 20 MB.")}` };
  return { file: out };
}
