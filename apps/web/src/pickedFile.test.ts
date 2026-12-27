import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_FILE_BYTES, sendableFile } from "./pickedFile";

const file = (name: string, type: string, size = 3) => new File([new Uint8Array(size)], name, { type });
const jpeg = async () => file("IMG_1.jpg", "image/jpeg");

test("an iPhone photo is sent as JPEG, also when the system names no type", async () => {
  for (const photo of [file("IMG_1.HEIC", ""), file("IMG_1", "image/heif")]) {
    const got = await sendableFile(photo, jpeg);
    assert.equal("file" in got && got.file.type, "image/jpeg");
  }
});

test("a photo the browser cannot open is refused with its name", async () => {
  const got = await sendableFile(file("IMG_1.heic", "image/heic"), async () => { throw new Error("no decoder"); });
  assert.ok("problem" in got && got.problem.startsWith("IMG_1.heic: "));
});

test("other files stay as they are, up to the limit of the relay", async () => {
  const sheet = file("costs.xlsx", "", MAX_FILE_BYTES);
  assert.deepEqual(await sendableFile(sheet, jpeg), { file: sheet });
  assert.ok("problem" in await sendableFile(file("big.pdf", "application/pdf", MAX_FILE_BYTES + 1), jpeg));
});
