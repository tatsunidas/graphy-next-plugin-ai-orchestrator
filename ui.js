/// <reference path="./graphy-plugin.d.ts" />
// @ts-check
/*
 * AI オーケストレータ。AI モデルを持つプラグイン（提供側）を「能力名」で束ねる。
 * 呼ぶ側（肺プラグインなど）は「肺葉の分割」を頼むだけで、どのプラグインのどのモデルが答えるかを知らない。
 * 提供側が返した結果は、契約（能力ごとの結果の形）で検査してから返す。外れたら補正せず止める。
 * 黙って別の提供側・別の方法へ切り替えない。研究用。診断には使わない。
 */

// ---------------------------------------------------------------------------
// 能力表
// ---------------------------------------------------------------------------

/** 肺葉（wholeBody_ct_segmentation の 5 ラベル）。気管は肺のマスクと気道の境の確認用に一緒に頼む。 */
export const LUNG_LOBES = ["lung_upper_lobe_left", "lung_lower_lobe_left", "lung_upper_lobe_right", "lung_middle_lobe_right", "lung_lower_lobe_right"];
export const LUNG_EXTRA = ["trachea"];

/**
 * このオーケストレータが受ける能力。`via` は提供側に求める能力（契約は MAJOR）。
 * `args` は提供側へ渡す引数、`allowed` は結果に現れてよい臓器名（これ以外が混ざったら契約違反として止める）。
 */
export const CAPABILITIES = {
  "segmentation.lung-lobes": {
    via: { capability: "segmentation.organs", major: 1 },
    title: "肺葉の分割（5 葉＋気管）",
    args: () => ({ organs: "肺, 気管", model: "wholeBody_ct_segmentation" }),
    allowed: [...LUNG_LOBES, ...LUNG_EXTRA],
    needAny: LUNG_LOBES,
  },
  "segmentation.organs": {
    via: { capability: "segmentation.organs", major: 1 },
    title: "臓器の分割（臓器名を指定）",
    args: (/** @type {any} */ a) => ({ organs: String(a.organs ?? "") }),
    allowed: null,
    needAny: null,
  },
};

/** 提供側を選ぶ優先順（既定）。ここに無いものは id の昇順。 */
export const PROVIDER_PRIORITY = ["vis-monai"];

export const NOTE = "研究用。診断には使わない。結果は外部の計算機で動く AI モデルの出力で、人が確認するまで正しいとは限らない。";

// ---------------------------------------------------------------------------
// 契約（提供側の結果の検査）。同じ MAJOR の中は項目の追加だけ。
// ---------------------------------------------------------------------------

const isObj = (v) => v != null && typeof v === "object" && !Array.isArray(v);
const isCount = (v) => Number.isSafeInteger(v) && v >= 1;
const isName = (v) => typeof v === "string" && /^[A-Za-z0-9 _.\-]{1,64}$/.test(v);

/**
 * 契約 `segmentation.organs` 1.x の結果を検査する。外れた項目を error に入れる（補正しない）。
 * @returns {{ok:true}|{ok:false, error:string}}
 */
export function validateOrgansResult(data, rule = { allowed: null, needAny: null }) {
  if (!isObj(data)) return { ok: false, error: "contract-violation:result" };
  if (data.ok !== true) return { ok: false, error: "contract-violation:ok" };
  if (typeof data.model !== "string" || !data.model) return { ok: false, error: "contract-violation:model" };
  if (!Array.isArray(data.organs) || data.organs.length === 0 || data.organs.length > 200) return { ok: false, error: "contract-violation:organs" };
  const seen = new Set();
  for (const o of data.organs) {
    if (!isObj(o) || !isName(o.name)) return { ok: false, error: "contract-violation:organs.name" };
    if (seen.has(o.name)) return { ok: false, error: "contract-violation:organs.duplicate" };
    seen.add(o.name);
    if (!isCount(o.voxels)) return { ok: false, error: "contract-violation:organs.voxels" };
    if (typeof o.volumeMl !== "number" || !Number.isFinite(o.volumeMl) || o.volumeMl < 0) return { ok: false, error: "contract-violation:organs.volumeMl" };
  }
  if (!Array.isArray(data.notFound) || !data.notFound.every(isName)) return { ok: false, error: "contract-violation:notFound" };
  if (data.modelVersion != null && typeof data.modelVersion !== "string") return { ok: false, error: "contract-violation:modelVersion" };
  if (rule.allowed) {
    const ok = new Set(rule.allowed);
    if (data.organs.some((o) => !ok.has(o.name))) return { ok: false, error: "contract-violation:organs.unexpected" };
  }
  if (rule.needAny && !data.organs.some((o) => rule.needAny.includes(o.name))) return { ok: false, error: "contract-violation:organs.none-of-expected" };
  return { ok: true };
}

/** 契約 `segmentation.organs.probe` 1.x の結果の検査。 */
export function validateProbeResult(data) {
  if (!isObj(data) || data.ok !== true) return { ok: false, error: "contract-violation:result" };
  if (typeof data.ready !== "boolean") return { ok: false, error: "contract-violation:ready" };
  if (!Array.isArray(data.missing) || !data.missing.every((m) => typeof m === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(m))) return { ok: false, error: "contract-violation:missing" };
  if (typeof data.python !== "string") return { ok: false, error: "contract-violation:python" };
  if (data.installCommand != null && typeof data.installCommand !== "string") return { ok: false, error: "contract-violation:installCommand" };
  if (data.ready && data.missing.length) return { ok: false, error: "contract-violation:ready-with-missing" };
  return { ok: true };
}

// ---------------------------------------------------------------------------
// 提供側の選択
// ---------------------------------------------------------------------------

const majorOf = (c) => Number(String(c).split(".")[0]);

/**
 * 提供側を選ぶ。互換でないもの・MAJOR が違うものは候補にしない。
 * 候補が無いときは、理由つきで失敗を返す（別の方法へ黙って切り替えない）。
 */
export function chooseProvider(listing, via, want = null, priority = PROVIDER_PRIORITY) {
  const same = listing.filter((l) => l.capability === via.capability);
  const usable = same.filter((l) => l.compatible && majorOf(l.contract) === via.major);
  const pool = want ? usable.filter((l) => l.pluginId === want) : usable;
  if (pool.length === 0) {
    return {
      ok: false,
      error: want && usable.length ? "provider-not-available" : "no-provider",
      considered: same.map((l) => ({
        pluginId: l.pluginId, pluginVersion: l.pluginVersion, contract: l.contract,
        compatible: l.compatible && majorOf(l.contract) === via.major,
        reason: l.reason ?? (majorOf(l.contract) === via.major ? null : `contract-major ${l.contract}`),
      })),
    };
  }
  const rank = (id) => { const i = priority.indexOf(id); return i < 0 ? 1000 : i; };
  const sorted = [...pool].sort((a, b) => rank(a.pluginId) - rank(b.pluginId) || a.pluginId.localeCompare(b.pluginId));
  return { ok: true, provider: sorted[0] };
}

// ---------------------------------------------------------------------------
// サービス
// ---------------------------------------------------------------------------

const provenanceOf = (p, data) => ({
  pluginId: p.pluginId,
  pluginVersion: p.pluginVersion,
  contract: p.contract,
  model: data.model,
  modelVersion: data.modelVersion ?? null,
  source: typeof data.source === "string" ? data.source : null,
});

const listFor = async (host, capability) => host.plugins.listServices({ capability });

export async function runCapability(host, args) {
  const spec = Object.prototype.hasOwnProperty.call(CAPABILITIES, String(args.capability)) ? CAPABILITIES[String(args.capability)] : null;
  if (!spec) return { ok: false, error: "unknown-capability", available: Object.keys(CAPABILITIES) };
  if (args.capability === "segmentation.organs" && !String(args.organs ?? "").trim()) return { ok: false, error: "bad-args", detail: "organs is required" };
  const listing = await listFor(host, spec.via.capability);
  const chosen = chooseProvider(listing, spec.via, args.provider ? String(args.provider) : null);
  if (!chosen.ok) return chosen;
  const p = chosen.provider;
  const who = { pluginId: p.pluginId, pluginVersion: p.pluginVersion };
  const r = await host.plugins.callService(p.pluginId, p.service, spec.args(args));
  if (!r.ok) return { ok: false, error: r.error, message: r.message, provider: who };
  const data = /** @type {any} */ (r.data);
  // 提供側が失敗を値で返したとき（取り消し・環境不足など）は、そのまま伝える
  if (isObj(data) && data.ok === false) {
    return { ok: false, error: String(data.error ?? "provider-failed").slice(0, 60), provider: who, packages: Array.isArray(data.packages) ? data.packages.slice(0, 8) : undefined };
  }
  const v = validateOrgansResult(data, { allowed: spec.allowed, needAny: spec.needAny });
  if (!v.ok) return { ok: false, error: v.error, provider: who, note: "結果は契約に合わないため使いません（補正していません）。提供側の更新を確認してください" };
  const present = data.organs.map((o) => o.name);
  return {
    ok: true,
    capability: String(args.capability),
    organs: data.organs.map((o) => ({ name: o.name, voxels: o.voxels, volumeMl: o.volumeMl })),
    notFound: data.notFound,
    lobesPresent: spec.needAny ? LUNG_LOBES.filter((n) => present.includes(n)) : undefined,
    lobesMissing: spec.needAny ? LUNG_LOBES.filter((n) => !present.includes(n)) : undefined,
    provenance: provenanceOf(p, data),
    note: NOTE,
  };
}

export async function listCapabilities(host) {
  const providers = await listFor(host, "segmentation.organs");
  return {
    ok: true,
    capabilities: Object.entries(CAPABILITIES).map(([name, c]) => ({
      name,
      title: c.title,
      needs: `${c.via.capability} ${c.via.major}.x`,
      providers: providers.map((p) => ({
        pluginId: p.pluginId, pluginVersion: p.pluginVersion, contract: p.contract,
        compatible: p.compatible && majorOf(p.contract) === c.via.major,
        reason: p.reason ?? (majorOf(p.contract) === c.via.major ? null : `contract-major ${p.contract}`),
      })),
    })),
    note: NOTE,
  };
}

export async function checkEnvironment(host) {
  const probes = await listFor(host, "segmentation.organs.probe");
  const out = [];
  for (const p of probes.filter((x) => x.compatible && majorOf(x.contract) === 1)) {
    const base = { pluginId: p.pluginId, pluginVersion: p.pluginVersion };
    const r = await host.plugins.callService(p.pluginId, p.service, {});
    if (!r.ok) { out.push({ ...base, ok: false, error: r.error }); continue; }
    const v = validateProbeResult(r.data);
    if (!v.ok) { out.push({ ...base, ok: false, error: v.error }); continue; }
    const d = /** @type {any} */ (r.data);
    out.push({ ...base, ok: true, ready: d.ready, missing: d.missing, python: d.python, installCommand: d.installCommand ?? null });
  }
  return { ok: true, providers: out, none: out.length === 0 };
}

export const services = {
  run_capability: async (args, host) => runCapability(host, args),
  list_capabilities: async (args, host) => listCapabilities(host),
  check_environment: async (args, host) => checkEnvironment(host),
};

export const aiTools = {
  ai_capabilities: async (args, host) => listCapabilities(host),
};

// ---------------------------------------------------------------------------
// 画面（解析メニューの窓）。空・読込中・エラー・正常の 4 状態。
// ---------------------------------------------------------------------------

/** 一覧を表示用の行にする（純関数）。 */
export function providerRows(listing) {
  return listing.map((p) => {
    const major = majorOf(p.contract) === 1;
    return {
      id: p.pluginId, name: p.pluginName, version: p.pluginVersion, capability: p.capability, contract: p.contract,
      ok: p.compatible && major,
      reason: !p.compatible ? String(p.reason ?? "互換でない") : major ? "" : `契約 ${p.contract} は未対応（この版は 1.x）`,
    };
  });
}

/** @param {any} host */
export async function activate(host) {
  const win = host.openWindow({ title: "AI オーケストレータ", width: 760, height: 560 });
  const root = win.container;
  root.style.cssText = "font: 13px system-ui, sans-serif; padding: 12px; overflow: auto; display: flex; flex-direction: column; gap: 8px;";
  const el = (tag, props = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "testid") e.dataset.testid = v;
      else if (k === "style") e.style.cssText = v;
      else e[k] = v;
    }
    for (const c of kids) e.append(c);
    return e;
  };
  const status = el("div", { testid: "orch-status", style: "min-height: 1.4em" });
  const table = el("div", { testid: "orch-providers" });
  const envBox = el("div", { testid: "orch-env", style: "display: flex; flex-direction: column; gap: 6px" });
  const refresh = el("button", { textContent: "再読込", testid: "orch-refresh" });
  const envBtn = el("button", { textContent: "計算機の環境を確認（画像は送りません）", testid: "orch-env-check" });
  root.append(
    el("div", { style: "font-weight: 600" }, "AI モデルを持つプラグイン（提供側）"),
    el("div", { style: "font-size: 11px; color: #9aa5b1" }, NOTE),
    el("div", { style: "display: flex; gap: 8px" }, refresh, envBtn),
    status, table, envBox,
  );
  const say = (text, state) => { status.textContent = text; status.dataset.state = state; };

  const load = async () => {
    say("提供側を確認しています…", "loading");
    table.replaceChildren();
    let listing;
    try {
      listing = await host.plugins.listServices({ capability: "segmentation.organs" });
    } catch (e) {
      say(`失敗: 提供側の一覧を取得できませんでした。原因: ${String(/** @type {any} */ (e)?.message ?? e).slice(0, 80)}。次の一手: 本体が 0.9.0 以降か確かめて、［再読込］を押してください`, "error");
      return;
    }
    const rows = providerRows(listing);
    if (rows.length === 0) {
      say("提供側がありません。AI モデルのプラグイン（MONAI Bundle 0.3.0 以降）を導入すると、ここに出ます。導入後に［再読込］を押してください", "empty");
      return;
    }
    const usable = rows.filter((r) => r.ok).length;
    say(`提供側 ${rows.length} 件（使える ${usable} 件）`, usable ? "ok" : "error");
    for (const r of rows) {
      table.append(el("div", { testid: `orch-row-${r.id}`, style: `display: flex; gap: 10px; padding: 4px 0; border-bottom: 1px solid #3e4c59; ${r.ok ? "" : "color: #ff8a80"}` },
        el("span", { style: "min-width: 170px; font-weight: 600" }, `${r.name} ${r.version}`),
        el("span", { style: "min-width: 220px" }, `${r.capability} ${r.contract}`),
        el("span", { testid: `orch-compat-${r.id}` }, r.ok ? "互換（○）" : `使えません（×）: ${r.reason}`)));
    }
  };

  const showEnv = async () => {
    say("計算機の環境を確認しています…", "loading");
    envBox.replaceChildren();
    const r = await checkEnvironment(host);
    if (r.none) { say("確認できる提供側がありません", "empty"); return; }
    say("環境の確認が終わりました", "ok");
    for (const p of r.providers) {
      const lines = [el("div", { style: "font-weight: 600" }, `${p.pluginId} ${p.pluginVersion}`)];
      if (!p.ok) lines.push(el("div", { style: "color: #ff8a80" }, `確認できませんでした（${p.error}）。取り消した／計算機が未設定のときは、もう一度押してください`));
      else if (p.ready) lines.push(el("div", {}, "揃っています"));
      else {
        lines.push(el("div", { style: "color: #ff8a80" }, `不足: ${p.missing.join(", ")}`));
        if (p.installCommand) lines.push(el("pre", { testid: `orch-install-${p.pluginId}`, style: "margin: 0; padding: 6px; background: #243b53; color: #f0f4f8; user-select: all" }, p.installCommand));
        lines.push(el("div", { style: "font-size: 11px" }, "上のコマンドを計算機で実行してから、もう一度確認してください（環境は自動では書き換えません）"));
      }
      envBox.append(el("div", { testid: `orch-envrow-${p.pluginId}` }, ...lines));
    }
  };
  refresh.addEventListener("click", () => { void load(); });
  envBtn.addEventListener("click", () => { void showEnv(); });
  await load();
}
