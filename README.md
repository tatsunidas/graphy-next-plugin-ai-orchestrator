# AI オーケストレータ（vis-ai-orchestrator）

**研究・教育用。診断機器ではない。**

GRAPHY-Next のプラグイン。AI モデルを持つプラグイン（**提供側**。今は MONAI Bundle）を**能力名**で束ねます。
解析のプラグイン（例: 肺の密度解析）は「肺葉の分割」を頼むだけで、どのプラグインのどのモデルが答えるかを知りません。

- 必要な本体: GRAPHY-Next **0.10.0 以降**（プラグイン同士の呼び出し H80）
- 提供側: `vis-monai` **0.3.0 以降**（`engines.plugins` で範囲を宣言。範囲外への更新は本体が導入時に止めます）
- 画像を外部の計算機へ送る同意は、**実際に送る提供側が毎回**出します（オーケストレータは画像に触れません）

## 能力

| 能力名 | 内容 | 提供側に求める契約 |
|---|---|---|
| `segmentation.lung-lobes` | 肺葉 5 つ＋気管の分割（`wholeBody_ct_segmentation`） | `segmentation.organs` 1.x |
| `segmentation.organs` | 臓器名（日本語・英語）を指定した分割 | `segmentation.organs` 1.x |

呼ぶ側は `host.plugins.callService("vis-ai-orchestrator", "run_capability", { capability: "segmentation.lung-lobes" })`。
返るのは**検査済みの要約**（臓器・ボクセル数・体積）と**出所**（プラグイン・版・モデル・モデルの版）です。マスク本体は提供側が ROI マネージャへ出します。

## 互換の管理（提供側の更新で壊れないために）

1. **契約の版**: 提供側は能力ごとに契約（`MAJOR.MINOR`）を宣言します。**同じ MAJOR の中は項目の追加だけ**です。このオーケストレータは `1.x` を扱い、`2.x` の提供側は候補にしません（`contract-major` の理由つきで窓に出ます）。
2. **導入・更新時**: 本体が `engines.plugins` を双方向に検査します（提供側の更新がこのプラグインの範囲を外れるときは止まります）。
3. **実行時**: 呼ぶ前に本体が契約の範囲を照合し、合わなければ呼びません。返ってきた結果は**契約の形で検査**し（型・範囲・もっともらしさ）、外れたら**補正せず止めます**（`contract-violation:<項目>`）。
4. **黙って切り替えない**: 提供側が無い・互換でない・結果が契約を外れたときは、理由つきで失敗を返します。別の提供側・別の方法へ自動では移りません。
5. **契約テスト**: `conformance.test.mjs` が、**本物の提供側**（MONAI プラグインの `ui.js`）の結果をこの版の契約に当てます。CI は提供側の**宣言した版**と**最新**の両方で回します（週 1 回も）。

## 窓（解析 ＞ AI オーケストレータ）

提供側の一覧（版・契約・互換の○×と理由）と、［計算機の環境を確認］（画像は送りません。不足と導入コマンドを出します。環境は書き換えません）。

## AI アシスタント（MCP）

`ai_capabilities`: 能力と提供側の一覧（画像には触れません）。⚠ 本体は `host.plugins` を書き込み系に分類するため、宣言上の `effect` は `write` です。実行は各提供側の既存ツール（例 `segment_run`）に任せます。

## 開発

```
npm run verify
GRAPHY_MONAI_DIR=<MONAI プラグインのチェックアウト> GRAPHY_REQUIRE_PROVIDER=1 npm run verify   # 適合テストを必須で通す
```

## リリース

タグ `v<version>`（`plugin.json` の版と一致）で、署名つきの zip の**下書き** Release を作ります。公開は、本体の 0.10.0 以降が公開されてから、下書きを実機で確かめて行います。

## ライセンス

GNU Affero General Public License v3.0 以降（AGPL-3.0-or-later。GRAPHY-Next 本体と同じ。`LICENSE`）。著作権は Visionary Imaging Services, Inc.。
