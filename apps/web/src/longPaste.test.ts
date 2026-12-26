import test from "node:test";
import assert from "node:assert/strict";
import {
  shouldBundlePastedText,
  nextPastedFileName,
  encodeTextBase64,
  bundleOversizedMessage,
  LONG_PASTE_CHAR_THRESHOLD,
  LONG_PASTE_LINE_THRESHOLD,
  OVERSIZED_SUBMIT_CHAR_THRESHOLD,
} from "./longPaste.ts";

test("shouldBundlePastedText triggers on >= 4000 chars", () => {
  assert.equal(shouldBundlePastedText("a".repeat(LONG_PASTE_CHAR_THRESHOLD)), true);
  assert.equal(shouldBundlePastedText("a".repeat(LONG_PASTE_CHAR_THRESHOLD - 1)), false);
});

test("shouldBundlePastedText triggers on >= 120 lines", () => {
  const manyLines = Array.from({ length: LONG_PASTE_LINE_THRESHOLD }, (_, i) => `line${i}`).join("\n");
  assert.equal(shouldBundlePastedText(manyLines), true);
  const fewLines = Array.from({ length: LONG_PASTE_LINE_THRESHOLD - 1 }, (_, i) => `line${i}`).join("\n");
  assert.equal(shouldBundlePastedText(fewLines), false);
});

test("shouldBundlePastedText stays false for normal text", () => {
  assert.equal(shouldBundlePastedText("hello world"), false);
  assert.equal(shouldBundlePastedText(""), false);
});

test("nextPastedFileName deduplicates cleanly", () => {
  assert.equal(nextPastedFileName([]), "pasted-text.txt");
  assert.equal(nextPastedFileName(["pasted-text.txt"]), "pasted-text-2.txt");
  assert.equal(
    nextPastedFileName(["pasted-text.txt", "pasted-text-2.txt"]),
    "pasted-text-3.txt",
  );
  assert.equal(
    nextPastedFileName(["pasted-text.txt", "pasted-text-3.txt"]),
    "pasted-text-2.txt",
  );
});

test("encodeTextBase64 round-trips UTF-8 text", () => {
  const text = "Umlaute äöüß und Emoji 🚀✨ plus ASCII";
  const encoded = encodeTextBase64(text);
  const decoded = Buffer.from(encoded, "base64").toString("utf-8");
  assert.equal(decoded, text);
});

test("bundleOversizedMessage returns null under threshold", () => {
  assert.equal(bundleOversizedMessage("a".repeat(OVERSIZED_SUBMIT_CHAR_THRESHOLD), []), null);
  assert.equal(bundleOversizedMessage("short", []), null);
});

test("bundleOversizedMessage returns attachment + short message over threshold", () => {
  const text = "x".repeat(OVERSIZED_SUBMIT_CHAR_THRESHOLD + 1);
  const result = bundleOversizedMessage(text, []);
  assert.ok(result);
  assert.equal(result.attachment.name, "message.txt");
  assert.equal(result.attachment.mime, "text/plain");
  assert.equal(result.message, "[Full message attached as message.txt]");
  assert.equal(
    Buffer.from(result.attachment.data, "base64").toString("utf-8"),
    text,
  );

  const second = bundleOversizedMessage(text, ["message.txt"]);
  assert.ok(second);
  assert.equal(second.attachment.name, "message-2.txt");
});
