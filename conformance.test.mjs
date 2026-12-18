// 本物の提供側（MONAI プラグインの ui.js）の segment_organs が、この版の契約（segmentation.organs 1.x）を満たすか。
// GRAPHY_MONAI_DIR に MONAI プラグインのチェックアウトを渡す。無いときは未達としてスキップする。
// GRAPHY_REQUIRE_PROVIDER=1（CI）のときは、無いこと自体を失敗にする（黙ってスキップして合格にしない）。
import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

import { runCapability, LUNG_LOBES, validateOrgansResult } from "./ui.js";

const dir = process.env.GRAPHY_MONAI_DIR;
const required = process.env.GRAPHY_REQUIRE_PROVIDER === "1";

function npy(bytes, shape) {
  let header = `{'descr': '|u1', 'fortran_order': False, 'shape': (${shape.join(", ")}), }`;
  const total = 10 + header.length + 1;
  header += " ".repeat((64 - (total % 64)) % 64) + "\n";
  const out = new Uint8Array(10 + header.length + bytes.length);
  out.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0]);
  new DataView(out.buffer).setUint16(8, header.length, true);
  out.set(new TextEncoder().encode(header), 10);
  out.set(bytes, 10 + header.length);
  return out;
}

test("提供側が指定されていること（CI では必須）", { skip: !required }, () => {
  assert.ok(dir, "GRAPHY_MONAI_DIR が未設定です");
});

test("本物の MONAI プラグインの segment_organs の結果が契約を満たし、肺葉 5 つ＋気管が検査を通る", { skip: dir ? false : "GRAPHY_MONAI_DIR 未設定（未達）" }, async () => {
  const monai = await import(pathToFileURL(join(dir, "ui.js")).href);
  const manifest = JSON.parse((await import("node:fs")).readFileSync(join(dir, "plugin.json"), "utf8"));
  const svc = manifest.services.find((s) => s.name === "segment_organs");
  assert.equal(svc.capability, "segmentation.organs");
  assert.equal(String(svc.contract).split(".")[0], "1", "このオーケストレータは契約 1.x を扱う");
  assert.ok(manifest.callableBy.includes("vis-ai-orchestrator"));

  // wholeBody_ct_segmentation のラベル: 13..17 が肺葉、43 が気管
  const NX = 4, NY = 3, NZ = 5, total = NX * NY * NZ;
  const a = new Uint8Array(total);
  [13, 14, 15, 16, 17, 43].forEach((v, k) => { for (let c = 0; c < 4; c++) a[k * 6 + c] = v; });
  const GEOM = { spacing: [10, 10, 10], origin: [0, 0, 0], direction: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] };
  const files = { "labels.json": new TextEncoder().encode(JSON.stringify({ geometry: GEOM })), "labels.npy": npy(a, [NZ, NY, NX]) };
  const shown = [];
  const providerHost = {
    getTargets: () => [{ kind: "image", modality: "CT", studyUid: "s", seriesUid: "r", tileId: "t1" }],
    compute: { runJob: async () => ({ ok: true, status: "ok", readFile: async (n) => files[n] ?? null }) },
    loadVolume: async () => ({ dims: [NX, NY, NZ], spacing: [10, 10, 10], ipp: [0, 0, 0], sliceStep: [0, 0, 10], worldToIndex: [0.1, 0, 0, 0, 0, 0.1, 0, 0, 0, 0, 0.1, 0, 0, 0, 0, 1] }),
    showLabelVolume: async (tile, req) => { shown.push(req); return { ok: true, segmentationId: "seg-1", segmentCount: req.table.length }; },
    removeLabelVolume: () => true,
  };
  const listed = { pluginId: "vis-monai", pluginName: "MONAI", pluginVersion: manifest.version, service: "segment_organs", capability: "segmentation.organs", contract: svc.contract, effect: "write", description: "", compatible: true };
  const host = { plugins: {
    listServices: async () => [listed],
    callService: async (_id, name, args) => ({ ok: true, data: await monai.services[name](args, providerHost), provider: {} }),
  } };
  const r = await runCapability(host, { capability: "segmentation.lung-lobes" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.lobesPresent, LUNG_LOBES);
  assert.deepEqual(r.lobesMissing, []);
  assert.equal(r.provenance.pluginVersion, manifest.version);
  assert.equal(shown.length, 1, "マスクは提供側が ROI マネージャへ出す");
  const raw = await monai.services.segment_organs({ organs: "肺, 気管", model: "wholeBody_ct_segmentation" }, providerHost);
  assert.deepEqual(validateOrgansResult(raw, { allowed: [...LUNG_LOBES, "trachea"], needAny: LUNG_LOBES }), { ok: true });
});
