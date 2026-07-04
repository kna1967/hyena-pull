# hyena-pull

Obsidian用の **pull専用** GitHub同期プラグイン。GitHubリポジトリの内容を一方向でvaultへ取り込む。
**push・commit・GitHubへの書き込みは一切行わない**(コード上にも存在しない)。

## できること / できないこと

- ✅ 指定ブランチのHEADが進んでいたら、変更・新規ファイルのみ取得してvaultへ書き込み
- ✅ リモートから消えたファイル(前回pull時点で存在し、今回のリモートtreeに無いもの)をローカルから削除
- ✅ `.obsidian/` 配下は読み書き・削除とも一切対象外(プラグイン自身の設定・他プラグインの設定を保護)
- ✅ HEAD SHAが前回と同じなら即座に「Up to date」で終了(無駄なAPI呼び出しをしない)
- ❌ push・commit・GitHubへの書き込みAPIは実装していない
- ❌ ローカルでの編集内容をGitHubへ反映する機能は無い(別の仕組みと併用する前提)

## 既知の制約(第1弾スケルトンの範囲)

- ファイル取得は GitHub Contents API の raw取得を使用しているため、**1ファイルあたり最大約1MB**の制約がある(GitHub側の仕様)。大きな添付ファイルがある場合は同期されない可能性がある。
- ファイル取得は逐次(直列)実行。ファイル数が多い初回フル同期は時間がかかる。
- リポジトリが非常に大きい場合、GitHubの recursive tree API がレスポンスを truncate する可能性がある(その場合はNoticeで警告表示)。
- 空になったフォルダの自動削除は行わない(Obsidian側では実害なし)。
- レート制限対策(リトライ・バックオフ)は未実装。

これらは将来のバージョンで検討する。

## 設定項目

| 項目 | 説明 |
|---|---|
| GitHub token | リポジトリの内容を読み取れるPersonal Access Token |
| Owner | リポジトリのオーナー(ユーザー名 or Organization名) |
| Repo | リポジトリ名 |
| Branch | 同期元のブランチ名 |
| Pull on startup | Obsidian起動時に自動でpullするか(既定: オフ) |

## 使い方

1. 設定タブでGitHub token / Owner / Repo / Branchを入力
2. リボンアイコン(ダウンロードアイコン)またはコマンドパレットの「Pull from GitHub」を実行
3. 変更が無ければ「Up to date」、あれば「Pulled N files, deleted M」がNoticeで表示される
4. エラーが起きた場合は必ずNoticeが表示され、詳細はデベロッパーコンソールに出力される(無音失敗はしない)

## iPhoneへの導入手順

1. ビルド成果物3点(`main.js` / `manifest.json` / `styles.css`※あれば)を用意する
2. iPhone側のObsidian vaultフォルダ内に `.obsidian/plugins/hyena-pull/` フォルダを作成する
   (Filesアプリ等でvaultフォルダ配下 `.obsidian/plugins/` に `hyena-pull` フォルダを新規作成)
3. 上記3点のファイルを `hyena-pull` フォルダ直下にコピーする
4. Obsidianを再起動する
5. 設定 → コミュニティプラグイン → 「Hyena Pull」を有効化する
6. プラグインの設定タブでGitHub token / Owner / Repo / Branchを入力する

## 開発

```bash
npm install
npm run dev    # 開発ビルド(watch)
npm run build  # 本番ビルド(main.js生成)
```

ビルド後、`main.js` / `manifest.json` / (存在すれば)`styles.css` の3点が配布対象。
`main.js` はビルド成果物のため本リポジトリには含めない(`.gitignore`参照)。
