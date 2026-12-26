export const LONG_PASTE_CHAR_THRESHOLD = 4000;
export const LONG_PASTE_LINE_THRESHOLD = 120;
export const OVERSIZED_SUBMIT_CHAR_THRESHOLD = 8000;

export function shouldBundlePastedText(text: string): boolean {
  return (
    text.length >= LONG_PASTE_CHAR_THRESHOLD ||
    text.split(/\r?\n/).length >= LONG_PASTE_LINE_THRESHOLD
  );
}

export function nextPastedFileName(existingNames: string[]): string {
  if (!existingNames.includes("pasted-text.txt")) return "pasted-text.txt";
  let n = 2;
  while (existingNames.includes(`pasted-text-${n}.txt`)) n += 1;
  return `pasted-text-${n}.txt`;
}

export function encodeTextBase64(text: string): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(text, "utf-8").toString("base64");
  }
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

export function makeTextAttachment(
  text: string,
  name: string,
): { data: string; mime: string; name: string } {
  return { data: encodeTextBase64(text), mime: "text/plain", name };
}

export function bundleOversizedMessage(
  text: string,
  existingNames: string[],
): { message: string; attachment: { data: string; mime: string; name: string } } | null {
  if (text.length <= OVERSIZED_SUBMIT_CHAR_THRESHOLD) return null;
  let name: string;
  if (!existingNames.includes("message.txt")) {
    name = "message.txt";
  } else {
    let n = 2;
    while (existingNames.includes(`message-${n}.txt`)) n += 1;
    name = `message-${n}.txt`;
  }
  const attachment = makeTextAttachment(text, name);
  return { message: `[Full message attached as ${name}]`, attachment };
}
