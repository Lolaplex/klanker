import assert from "node:assert/strict";
import { test } from "node:test";
import { INLINE_BYTES, sendableFile, sendAhead, sendFilesAhead, UploadError } from "./pickedFile";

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

test("a file of any size can be sent; what does not fit into the message goes ahead", async () => {
  const film = file("film.mov", "video/quicktime", INLINE_BYTES + 1);
  assert.deepEqual(await sendableFile(film, jpeg), { file: film });
  assert.equal(sendAhead(film.size, []), true);
  assert.equal(sendAhead(INLINE_BYTES, []), false);
  const held = [{ name: "a.pdf", data: "x".repeat(INLINE_BYTES) }];
  assert.equal(sendAhead(INLINE_BYTES / 2, held), true, "small files add up");
});

test("a message names the files that were sent ahead and keeps their order", async () => {
  const film = file("film.mov", "video/quicktime");
  const sent = await sendFilesAhead(
    [{ file: film, name: "film.mov" }, { data: "YQ==", name: "a.txt" }],
    async (f) => ({ id: "art_0123456789abcdef", name: f.name, sha256: "ab", url: "" }),
  );
  assert.deepEqual(sent, [
    { artifact: "art_0123456789abcdef", sha256: "ab", name: "film.mov", mime: undefined },
    { data: "YQ==", name: "a.txt" },
  ]);
  await assert.rejects(
    sendFilesAhead([{ file: film }], async () => { throw new UploadError("film.mov: no"); }), UploadError);
});
