import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeQrMatrix } from "./qr.ts";
import { hostPickerRows } from "./hostPicker.ts";
import { mergeDeviceRows } from "./wsShare.ts";

const FORMAT_BITS_L = [0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976];

function formatCopy1(mat: boolean[][]): number {
  const b = (x: number, y: number) => (mat[y][x] ? 1 : 0);
  let bits = 0;
  const put = (pos: number, bit: number) => { if (bit) bits |= 1 << pos; };
  for (let i = 0; i < 6; i++) put(14 - i, b(i, 8));
  put(8, b(7, 8));
  put(7, b(8, 8));
  put(6, b(8, 7));
  for (let i = 0; i < 6; i++) put(5 - i, b(8, 5 - i));
  return bits;
}

function formatCopy2(mat: boolean[][]): number {
  const size = mat.length;
  const b = (x: number, y: number) => (mat[y][x] ? 1 : 0);
  let bits = 0;
  const put = (pos: number, bit: number) => { if (bit) bits |= 1 << pos; };
  for (let i = 0; i < 7; i++) put(14 - i, b(8, size - 1 - i));
  for (let i = 0; i < 8; i++) put(7 - i, b(size - 8 + i, 8));
  return bits;
}

describe("W13C ISO-18004 QR encoder", () => {
  it("stamps MSB-first format bits in both copies and preserves the dark module", () => {
    const cases: [number, number][] = [
      [1, 21],   // v1
      [18, 25],  // v2
      [40, 29],  // v3
      [140, 45], // v7
    ];
    for (const [len, size] of cases) {
      const mat = encodeQrMatrix("x".repeat(len));
      assert.equal(mat.length, size);
      assert.equal(mat[size - 8][8], true, `dark module missing at v${(size - 17) / 4}`);
      const c1 = formatCopy1(mat);
      const c2 = formatCopy2(mat);
      assert.equal(c1, c2);
      assert.ok(FORMAT_BITS_L.includes(c1), `unknown ECC-L format word ${c1.toString(16)}`);
    }
  });
});

it("folds relayed spoke self aliases into one canonical channel device row", () => {
  const payload = {
    workspace: "w1",
    sync_policy: "synced",
    owner: "dev-me",
    default_host: "dev-me",
    hub_offline: false,
    self_device_id: "dev-me",
    hosts: [
      { device_id: "dev-me", host_id: "host-local", label: "devbox", role: "host", self: false, online: true, via: "local", last_seen: 0, status: "online", leases: [] },
      { device_id: "host-local", label: "devbox", role: "host", self: true, online: true, via: "local", last_seen: 0, status: "online", leases: [] },
      { device_id: "hub1", label: "klanker-vps", role: "hub", self: false, online: true, via: "hub", last_seen: 0, status: "online", leases: [] },
    ],
  };
  const picker = hostPickerRows(payload as never);
  assert.equal(picker.filter((r) => r.deviceId === "dev-me").length, 1);
  assert.equal(picker.filter((r) => r.deviceId === "host-local").length, 0);
  const shareRows = mergeDeviceRows(payload as never, []);
  assert.equal(shareRows.filter((r) => r.device_id === "dev-me").length, 1);
  assert.equal(shareRows.filter((r) => r.device_id === "host-local").length, 0);
  assert.equal(shareRows.find((r) => r.device_id === "dev-me")?.self, true);
});
