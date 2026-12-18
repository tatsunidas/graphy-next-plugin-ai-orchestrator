// node --test orchestrator.test.mjs
// 提供側は偽物で置き換える。負例（契約違反・互換なし・提供側なし）を先に見る。
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

import {
  CAPABILITIES, LUNG_LOBES, validateOrgansResult, validateProbeResult, chooseProvider, providerRows,
  runCapability, listCapabilities, checkEnvironment, services, aiTools, activate,
} from "./ui.js";

const manifest = JSON.parse(readFileSync(new URL("./plugin.json", import.meta.url), "utf8"));

const listing = (over = {}) => ({
  pluginId: "vis-monai", pluginName: "MONAI Bundle", pluginVersion: "0.3.0", service: "segment_organs",
  capability: "segmentation.organs", contract: "1.0", effect: "write", description: "", compatible: true, ...over,
});
const good = () => ({
  ok: true, model: "wholeBody_ct_segmentation", modelVersion: "0.2.9", source: "MONAI Model Zoo",
  organs: [...LUNG_LOBES.map((n, i) => ({ name: n, voxels: 1000 + i, volumeMl: 500 + i })), { name: "trachea", voxels: 50, volumeMl: 20 }],
  notFound: [],
});
function fakeHost({ list = [listing()], call } = {}) {
  const calls = [];
  return {
    calls,
    plugins: {
      listServices: async (f) => list.filter((l) => !f?.capability || l.capability === f.capability),
      callService: async (id, svc, args) => { calls.push({ id, svc, args }); return call ? call(id, svc, args) : { ok: true, data: good(), provider: { pluginId: id } }; },
    },
  };
}

// ---- 契約の検査（負例） ----
test("validateOrgansResult: 負例 — 各項目の違反が、狙った項目名で落ちる", () => {
  const rule = { allowed: [...LUNG_LOBES, "trachea"], needAny: LUNG_LOBES };
  const bad = (mut, expected) => {
    const d = good();
    mut(d);
    const r = validateOrgansResult(d, rule);
    assert.equal(r.ok, false, expected);
    assert.equal(r.error, `contract-violation:${expected}`);
  };
  bad((d) => { d.organs[0].voxels = -61; }, "organs.voxels"); // 臓器番号が化けた型の事故（負の値）
  bad((d) => { d.organs[0].voxels = 1.5; }, "organs.voxels");
  bad((d) => { d.organs[0].voxels = 0; }, "organs.voxels");
  bad((d) => { d.organs[0].volumeMl = NaN; }, "organs.volumeMl");
  bad((d) => { d.organs[0].volumeMl = -1; }, "organs.volumeMl");
  bad((d) => { d.organs[0].name = 714; }, "organs.name");
  bad((d) => { d.organs[1].name = d.organs[0].name; }, "organs.duplicate");
  bad((d) => { d.organs.push({ name: "liver", voxels: 5, volumeMl: 1 }); }, "organs.unexpected");
  bad((d) => { d.organs = [{ name: "trachea", voxels: 5, volumeMl: 1 }]; }, "organs.none-of-expected");
  bad((d) => { d.organs = []; }, "organs");
  bad((d) => { delete d.organs; }, "organs");
  bad((d) => { delete d.notFound; }, "notFound");
  bad((d) => { d.model = ""; }, "model");
  bad((d) => { d.ok = false; }, "ok");
  bad((d) => { d.modelVersion = 3; }, "modelVersion");
  assert.equal(validateOrgansResult("x").error, "contract-violation:result");
  assert.equal(validateOrgansResult(null).error, "contract-violation:result");
  assert.equal(validateOrgansResult([]).error, "contract-violation:result");
});

test("validateOrgansResult: 正例（追加の項目があっても通る＝同じ MAJOR の中は追加のみ）", () => {
  assert.deepEqual(validateOrgansResult(good(), { allowed: [...LUNG_LOBES, "trachea"], needAny: LUNG_LOBES }), { ok: true });
  assert.deepEqual(validateOrgansResult({ ...good(), future: { x: 1 } }), { ok: true });
});

test("validateProbeResult: 負例と正例", () => {
  const ok = { ok: true, ready: false, missing: ["monai"], python: "/p", installCommand: "/p -m pip install monai" };
  assert.deepEqual(validateProbeResult(ok), { ok: true });
  assert.equal(validateProbeResult({ ...ok, ready: "yes" }).error, "contract-violation:ready");
  assert.equal(validateProbeResult({ ...ok, missing: ["a; rm -rf /"] }).error, "contract-violation:missing");
  assert.equal(validateProbeResult({ ...ok, ready: true }).error, "contract-violation:ready-with-missing");
  assert.equal(validateProbeResult({ ...ok, python: 3 }).error, "contract-violation:python");
  assert.equal(validateProbeResult({ ok: false }).error, "contract-violation:result");
});

// ---- 提供側の選択 ----
test("chooseProvider: 負例 — 提供側なし・互換でない・MAJOR 違いは選ばず、理由を返す（別の方法へ切り替えない）", () => {
  const via = { capability: "segmentation.organs", major: 1 };
  const none = chooseProvider([], via);
  assert.equal(none.ok, false);
  assert.equal(none.error, "no-provider");
  const incompat = chooseProvider([listing({ compatible: false, reason: "engines.plugins" })], via);
  assert.equal(incompat.error, "no-provider");
  assert.equal(incompat.considered[0].reason, "engines.plugins");
  const major2 = chooseProvider([listing({ contract: "2.0" })], via);
  assert.equal(major2.error, "no-provider");
  assert.match(major2.considered[0].reason, /contract-major 2\.0/);
  const wanted = chooseProvider([listing()], via, "vis-other");
  assert.equal(wanted.error, "provider-not-available", "指定した提供側が使えないとき、別の提供側へは切り替えない");
  assert.equal(chooseProvider([listing({ compatible: false })], via, "vis-monai").error, "no-provider");
});

test("chooseProvider: 優先順（既定）→ 指定 → id 昇順", () => {
  const via = { capability: "segmentation.organs", major: 1 };
  const a = listing({ pluginId: "vis-aaa" });
  const m = listing();
  assert.equal(chooseProvider([a, m], via).provider.pluginId, "vis-monai");
  assert.equal(chooseProvider([a, m], via, "vis-aaa").provider.pluginId, "vis-aaa");
  assert.equal(chooseProvider([listing({ pluginId: "vis-zzz" }), a], via).provider.pluginId, "vis-aaa");
  assert.equal(chooseProvider([a, m], via, "vis-monai", []).provider.pluginId, "vis-monai");
});

// ---- run_capability ----
test("run_capability: 負例 — 未知の能力・提供側なし・提供側の失敗・契約違反は ok:false で、結果を補正しない", async () => {
  assert.equal((await runCapability(fakeHost(), { capability: "nope" })).error, "unknown-capability");
  assert.equal((await runCapability(fakeHost(), { capability: "segmentation.organs", organs: " " })).error, "bad-args");
  assert.equal((await runCapability(fakeHost({ list: [] }), { capability: "segmentation.lung-lobes" })).error, "no-provider");
  const incompat = fakeHost({ list: [listing({ compatible: false, reason: "contract-mismatch" })] });
  const r0 = await runCapability(incompat, { capability: "segmentation.lung-lobes" });
  assert.equal(r0.error, "no-provider");
  assert.equal(incompat.calls.length, 0, "互換でない提供側は呼ばない");

  const failed = fakeHost({ call: async () => ({ ok: false, error: "cancelled", message: "m" }) });
  assert.equal((await runCapability(failed, { capability: "segmentation.lung-lobes" })).error, "cancelled");

  const declined = fakeHost({ call: async () => ({ ok: true, data: { ok: false, error: "declined" }, provider: {} }) });
  const d = await runCapability(declined, { capability: "segmentation.lung-lobes" });
  assert.deepEqual([d.ok, d.error], [false, "declined"]);

  const envMissing = fakeHost({ call: async () => ({ ok: true, data: { ok: false, error: "environment-missing", packages: ["monai"] }, provider: {} }) });
  assert.deepEqual((await runCapability(envMissing, { capability: "segmentation.lung-lobes" })).packages, ["monai"]);

  // ラベルが化けた（負・非整数）、臓器違い、必要な臓器が 1 つも無い → 補正せず止める
  for (const [mut, err] of [
    [(d) => { d.organs[2].voxels = -61; }, "contract-violation:organs.voxels"],
    [(d) => { d.organs[0].name = "liver"; }, "contract-violation:organs.unexpected"],
    [(d) => { d.organs = [{ name: "trachea", voxels: 3, volumeMl: 1 }]; }, "contract-violation:organs.none-of-expected"],
  ]) {
    const d2 = good();
    mut(d2);
    const r = await runCapability(fakeHost({ call: async () => ({ ok: true, data: d2, provider: {} }) }), { capability: "segmentation.lung-lobes" });
    assert.equal(r.ok, false);
    assert.equal(r.error, err);
    assert.equal(r.organs, undefined, "違反した結果の中身は返さない");
  }
});

test("run_capability: 正例 — 肺葉は「肺, 気管」と wholeBody で頼み、出所つきの検査済みの要約を返す", async () => {
  const h = fakeHost();
  const r = await runCapability(h, { capability: "segmentation.lung-lobes" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(h.calls, [{ id: "vis-monai", svc: "segment_organs", args: { organs: "肺, 気管", model: "wholeBody_ct_segmentation" } }]);
  assert.deepEqual(r.provenance, { pluginId: "vis-monai", pluginVersion: "0.3.0", contract: "1.0", model: "wholeBody_ct_segmentation", modelVersion: "0.2.9", source: "MONAI Model Zoo" });
  assert.deepEqual(r.lobesMissing, []);
  assert.equal(r.lobesPresent.length, 5);
  assert.match(r.note, /診断には使わない/);
});

test("run_capability: 肺葉が一部だけ返ったら、揃った分と無い葉を明記する", async () => {
  const d = good();
  d.organs = d.organs.filter((o) => o.name !== "lung_middle_lobe_right");
  d.notFound = ["lung_middle_lobe_right"];
  const r = await runCapability(fakeHost({ call: async () => ({ ok: true, data: d, provider: {} }) }), { capability: "segmentation.lung-lobes" });
  assert.equal(r.ok, true);
  assert.deepEqual(r.lobesMissing, ["lung_middle_lobe_right"]);
  assert.equal(r.lobesPresent.length, 4);
});

test("run_capability: segmentation.organs は臓器名をそのまま渡す。提供側の指定も効く", async () => {
  const h = fakeHost({ list: [listing(), listing({ pluginId: "vis-other", pluginName: "Other" })], call: async () => ({ ok: true, data: { ok: true, model: "m", organs: [{ name: "liver", voxels: 4, volumeMl: 1 }], notFound: [] }, provider: {} }) });
  const r = await runCapability(h, { capability: "segmentation.organs", organs: "肝臓", provider: "vis-other" });
  assert.equal(r.ok, true);
  assert.deepEqual(h.calls[0], { id: "vis-other", svc: "segment_organs", args: { organs: "肝臓" } });
});

// ---- 一覧・環境 ----
test("list_capabilities: 能力ごとに、提供側の版・契約・互換の可否と理由を返す", async () => {
  const r = await listCapabilities(fakeHost({ list: [listing(), listing({ pluginId: "vis-old", contract: "2.0" }), listing({ pluginId: "vis-bad", compatible: false, reason: "contract-mismatch" })] }));
  const lobes = r.capabilities.find((c) => c.name === "segmentation.lung-lobes");
  assert.deepEqual(lobes.providers.map((p) => [p.pluginId, p.compatible]), [["vis-monai", true], ["vis-old", false], ["vis-bad", false]]);
  assert.match(lobes.providers[1].reason, /contract-major 2\.0/);
  assert.equal(lobes.providers[2].reason, "contract-mismatch");
});

test("check_environment: 提供側の probe を呼び、導入コマンドを返す。壊れた結果は error。互換でない提供側は呼ばない", async () => {
  const probe = (over = {}) => listing({ service: "probe", capability: "segmentation.organs.probe", ...over });
  const okData = { ok: true, ready: false, missing: ["monai"], python: "/p", installCommand: "/p -m pip install monai" };
  const h = fakeHost({ list: [probe(), probe({ pluginId: "vis-bad", compatible: false })], call: async () => ({ ok: true, data: okData, provider: {} }) });
  const r = await checkEnvironment(h);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(r.providers[0].installCommand, "/p -m pip install monai");
  const broken = await checkEnvironment(fakeHost({ list: [probe()], call: async () => ({ ok: true, data: { ok: true, ready: true, missing: ["x"], python: "p" }, provider: {} }) }));
  assert.equal(broken.providers[0].ok, false);
  assert.equal(broken.providers[0].error, "contract-violation:ready-with-missing");
  assert.equal((await checkEnvironment(fakeHost({ list: [] }))).none, true);
});

// ---- 宣言との整合 ----
test("plugin.json: services と実装の名前が一致し、能力・契約・effect・権限・requires・callableBy を宣言している", () => {
  assert.deepEqual(Object.keys(services).sort(), manifest.services.map((s) => s.name).sort());
  assert.deepEqual(Object.keys(aiTools), manifest.aiTools.map((t) => t.name));
  for (const s of manifest.services) {
    assert.match(s.capability, /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*){1,3}$/);
    assert.match(s.contract, /^\d+\.\d+$/);
    assert.equal(s.effect, "write", `${s.name}: host.plugins は write 扱い`);
  }
  assert.ok(manifest.permissions.includes("plugin-call"));
  assert.deepEqual(manifest.callableBy, ["vis-lung-density"]);
  for (const c of Object.values(CAPABILITIES)) {
    assert.ok(manifest.requires[c.via.capability], `${c.via.capability} を requires に宣言する`);
    assert.match(manifest.requires[c.via.capability], new RegExp(`^>=${c.via.major}\\.0 <${c.via.major + 1}\\.0$`));
  }
  assert.ok(manifest.requires["segmentation.organs.probe"]);
  const runSpec = manifest.services.find((s) => s.name === "run_capability");
  assert.deepEqual(runSpec.parameters.properties.capability.enum.sort(), Object.keys(CAPABILITIES).sort());
});

// ---- 画面（4 状態を通す DOM の煙テスト） ----
function fakeDom() {
  const mk = (tag) => {
    const e = { tag, children: [], dataset: {}, style: {}, listeners: {}, textContent: "",
      append(...k) { this.children.push(...k); }, replaceChildren(...k) { this.children = k; },
      addEventListener(t, f) { this.listeners[t] = f; } };
    return e;
  };
  globalThis.document = { createElement: mk };
  return mk;
}
const textOf = (e) => (typeof e === "string" ? e : [e.textContent, ...e.children.map(textOf)].join(" "));
const find = (e, id) => (e.dataset?.testid === id ? e : (e.children ?? []).map((c) => (typeof c === "string" ? null : find(c, id))).find(Boolean));

test("activate: 空・正常・（取得失敗）の状態を出し、互換でない提供側は × と理由を出す", async () => {
  const mk = fakeDom();
  for (const [list, state, re] of [
    [[], "empty", /提供側がありません/],
    [[listing()], "ok", /使える 1 件/],
    [[listing({ compatible: false, reason: "engines.plugins" })], "error", /使えません（×）: engines\.plugins/],
  ]) {
    const root = mk("div");
    await activate({ openWindow: () => ({ container: root }), plugins: { listServices: async () => list } });
    assert.equal(find(root, "orch-status").dataset.state, state);
    assert.match(textOf(root), re);
  }
  const root = mk("div");
  await activate({ openWindow: () => ({ container: root }), plugins: { listServices: async () => { throw new Error("denied"); } } });
  assert.equal(find(root, "orch-status").dataset.state, "error");
  assert.match(textOf(find(root, "orch-status")), /次の一手/);
});

test("activate: 環境確認ボタンで導入コマンドが出る（環境は書き換えない）", async () => {
  const mk = fakeDom();
  const root = mk("div");
  const probe = listing({ service: "probe", capability: "segmentation.organs.probe" });
  await activate({
    openWindow: () => ({ container: root }),
    plugins: {
      listServices: async (f) => (f?.capability === "segmentation.organs.probe" ? [probe] : [listing()]),
      callService: async () => ({ ok: true, data: { ok: true, ready: false, missing: ["monai"], python: "/p", installCommand: "/p -m pip install monai" }, provider: {} }),
    },
  });
  await find(root, "orch-env-check").listeners.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.match(textOf(find(root, "orch-env")), /\/p -m pip install monai/);
});

test("providerRows: MAJOR が 1 でない契約は使えない行になる", () => {
  const rows = providerRows([listing(), listing({ pluginId: "x", contract: "2.1" })]);
  assert.deepEqual(rows.map((r) => r.ok), [true, false]);
  assert.match(rows[1].reason, /未対応/);
});
