# 画面コーチの開発とテスト

[概要](README.md) · [導入手順](DEPLOY.md) · [試験方法](#試験) 

ブラウザーで動く画面は `public/`、Cloudflare Workers の処理は `worker/src/`、両方が参照する定義は `shared/` にあります。テストだけなら Cloudflare や OpenAI へのログインは不要です。

## 公開前の確認

- 設定変更を共有する場合は [設定例](worker/wrangler.example.jsonc) に架空の値を使ってください。手元の `worker/wrangler.jsonc` は Git の対象外です。
- `git status --short` と `git diff --cached --name-only` で、設定、録画、履歴、診断ログが含まれていないことを確認してください。すでに追跡済みのファイルや過去のコミットには `.gitignore` が効きません。
- フォルダをそのまま ZIP にして配布すると、Git の除外設定は適用されません。公開用のファイルだけが入ったコミットから配布してください。
- 不具合の報告にはブラウザー、再現手順、期待した結果、実際の結果を添えてください。認証ヘッダー、メールアドレス、実際の ID、会話本文や画面が写った画像は取り除いてください。

## ファイル

| ファイル | 内容 |
|---|---|
| `DEPLOY.md` | デプロイ手順（設置、確認、困ったとき、更新、後片付け） |
| `worker/src/entry.ts` | Worker の入口と会話単位の Durable Object |
| `worker/src/index.ts` | Access 認証、API の振り分け、利用記録と AI 処理 |
| `worker/src/env.ts` | Worker と保存処理で共有するバインディングの型 |
| `worker/src/http.ts` | 同一オリジンの確認、リクエスト本文の読み取り、JSON 応答 |
| `worker/src/storage.ts` | 認証後の R2 操作、履歴の取得、会話フォルダごとの更新・復元・削除 |
| `worker/src/body.ts` | バイト数を確認しながら受信する共通処理 |
| `worker/wrangler.example.jsonc` | 手元で `wrangler.jsonc` にコピーして使う設定例。名前・バインディング・D1・R2・上限などの設定 |
| `worker/check-limits.mjs` | デプロイ前に日次上限の設定を点検する（`npm run check:limits`） |
| `worker/schema.sql` | 利用記録のテーブル（Worker が最初に自動で作るので、普段は不要） |
| `worker/test/` | 自動の試験（画面の動き、保存、設定、作業日記、履歴、認証、利用記録。`npm test`） |
| `public/diagnostics.mjs` | 通信・保存の障害と復旧の表示、設定の確認、診断結果の出力 |
| `public/costs.mjs` | 通話時間の内訳、料金グラフ、予算警告、CSV保存 |
| `public/usage-journal.mjs` | 利用秒数の端末への一時保存と再送 |
| `public/daily-usage.mjs` | 日次の利用状況、残り時間と警告 |
| `worker/src/upstream.ts` | 外部応答の時間・容量制限とログ |
| `public/video-trend.mjs` | 映像・通信統計の短期履歴と推移グラフ |
| `public/video-quality.mjs` | 通信状態・CPU 制限・エンコード時間に応じた送信画質調整 |
| `public/index.html`、`studio.css` | 会話画面の構造とデザイン |
| `public/main.mjs`、`studio.mjs` | 画面の起動、会話の開始・再接続・終了、各機能の連携 |
| `public/studio-settings.mjs` | 設定の保存・復元、開始前の表示、引き継ぎと接続時の入力値 |
| `public/preview.mjs` | プレビューの拡大・最大化・復元、字幕から文字起こしへの移動 |
| `public/wake-lock.mjs` | 画面スリープ防止の要求と解放 |
| `public/access-recovery.mjs` | 再認証待ちの表示、期限、利用者の再確認 |
| `public/file-storage.mjs`、`public/local-io.mjs` | PCフォルダの選択・記憶・権限確認、処理の待機期限、文字ファイルの書き込み、ダウンロード |
| `public/text-saves.mjs` | 文字起こしの自動・手動保存、保存先ごとの書き込み順序と再送 |
| `public/interface.mjs`、`public/interface.css` | 各画面の配色・文字サイズ・移動・キーボード操作 |
| `public/markdown.mjs` | 作業日記・手順書・報告書などのプレビュー |
| `public/diary.mjs` | 作業日記の生成、表示、コピー、元の会話への保存 |
| `public/save-state.mjs` | 保存状況・エラー・保持量の表示、未保存時のページ終了確認 |
| `public/call-microphone.mjs` | 通話中の入力トラック、マイク交換、切断検知、ミュート |
| `public/microphone.mjs` | マイク一覧、指定した音声入力の取得と照合 |
| `public/media-health.mjs` | 通話前の機器確認、無音の検出、録画容量の予測と警告 |
| `public/video-overlay.mjs` | 画面とカメラの合成プレビュー、左右分割と小窓の描画、合成トラックの解放 |
| `public/overlay-layout.mjs` | 配置の選択と保存、ドラッグとキーボード操作 |
| `public/camera-picker.mjs` | カメラの一覧、機器の照合、共有前のプレビューと確認 |
| `public/video-share.mjs` | 共有範囲の確認、画面とカメラの切り替え、映像送信の休止・再開、再接続時の共有制御 |
| `public/video-motion.mjs` | フレームの取得、画面の変化の検出、静止時間の計測 |
| `public/mini-window.mjs` | 小窓の表示、操作部の移動と復元 |
| `public/rtc.mjs` | WebRTC 接続の作成と破棄、接続候補の収集、音声受信とデータチャネル |
| `public/session-audio.mjs` | 音量計測と録画の音声入力、マイク交換・切断時の後片付け |
| `public/recording.mjs` | 画面全体の録画確認、音声の合成、録画の一時停止・分割・保存 |
| `public/transcript.mjs` | 発言とメモの表示、再接続時の会話履歴、Markdown と WebVTT 字幕の生成 |
| `public/network.mjs` | 通信状態の表示、再試行、R2 の保存先と応答の確認 |
| `public/multipart.mjs` | 録画の分割送信、完了処理、手動再送 |
| `public/pending.mjs` | 録画・下書きの一時保存、タブ間の同期、個別の復元と再送 |
| `public/pending-store.mjs` | IndexedDB の読み書き、版の確認、送信済みの記録と削除 |
| `public/resend.mjs` | 手動再送信の再試行、進捗表示、中止 |
| `public/search-text.mjs` | 検索用の正規化、複数語の照合、原文の一致位置 |
| `public/pending-integrity.mjs` | 録画断片の検証、チェックサムの計算、旧形式の控えの照合 |
| `public/pending-batch.mjs` | 一括再送時のロック取得、全件の事前照合、進捗表示と停止 |
| `public/pending-view.mjs` | 復元一覧の表示、絞り込み、選択の維持、診断と操作の受付 |
| `public/pending-preview.mjs` | 端末に残した動画・字幕・テキストのプレビューと検索 |
| `public/theme.css`、`brand.svg`、`coach.svg` | 共通デザインとイラスト |
| `public/signed-in.html` | ログインし直したことを知らせるページ |
| `public/history.html`、`history.css`、`history.js` | 作業履歴の表示、操作、動画と字幕、手順書、各機能の連携 |
| `public/history-core.mjs` | 検索索引、字幕や報告期間の処理、履歴機能の公開窓口 |
| `public/history-reader.mjs` | PC・R2 の一覧と本文の読み込み、ページ境界、版ごとのキャッシュ |
| `public/history-writer.mjs` | 編集内容の保存、競合の検知、保存応答が途切れた場合の照合 |
| `public/history-search.mjs` | 先読み・全文検索の開始と中止、検索途中の表示更新 |
| `public/history-drafts.mjs` | 下書きの保存と復元 |
| `public/history-backup.mjs` | 会話のバックアップ・復元、PC と R2 の照合・補完 |
| `public/work-library.mjs` | 作業日記・報告書・旧版の控えを利用者別に IndexedDB へ保存 |
| `public/admin.html` | 管理画面 |
| `shared/session-config.mjs` | GPT-Live に渡す設定、画面コーチの指示文、調べる先、作業日記の指示 |
| `shared/session-config.d.mts` | 上のファイルを Worker（TypeScript）から使うための型宣言 |

| API | やること |
|---|---|
| `GET /api/config` | 画面の選択肢、D1・R2 の有無、本人の保存先を返す |
| `POST /api/session` | セッションを作る。`POST /v1/live/sessions` |
| `GET /api/history`、`GET /api/history/file?name=…` | 本人のR2記録の一覧とファイル取得（動画の範囲指定対応） |
| `POST /api/history/delete` | 指定した会話をごみ箱へ移動 |
| `GET /api/history?trash=1` | 自分のごみ箱の一覧 |
| `POST /api/history/restore` | ごみ箱から復元 |
| `POST /api/history/purge` | ごみ箱で確認したファイルを完全削除 |
| `POST /api/history/protect`、`POST /api/history/unprotect` | 削除保護と解除 |
| `POST /api/history/ai` | 手順書・日報・週報の生成、履歴検索、TODO の再整理 |
| `POST /api/diary` | 作業日記。`POST /v1/responses` |
| `POST /api/store/put?name=…` | R2 に文字のファイル（md・txt・vtt・json、5 MiB まで）を置く |
| `POST /api/store/mpu-create?name=…` | R2 に録画を置き始める（マルチパート） |
| `PUT /api/store/mpu-part?name=…&uploadId=…&part=N` | 録画の一部（10 MiB まで。ページは 8 MiB ずつ送る） |
| `POST /api/store/mpu-complete?name=…&uploadId=…` | 録画を仕上げる |
| `POST /api/store/mpu-abort?name=…&uploadId=…` | 録画をやめる |
| `GET /api/costs` | 本人の通話実績。全員合計は管理者のみ |
| `POST /api/usage`・`GET /api/limits`・`GET /api/admin/summary` | 利用時間の記録・今日の上限・管理画面 |
| `GET /api/check` | 料金のかからない接続確認（`GET /v1/models`） |

通常画面、管理画面、`/api/config` を含むすべての API に Cloudflare Access のログインが必要です。POST と PUT は同じページから来たものだけ受け付けます。`name` は「会話フォルダ名/ファイル名」の形だけ受け付け、`..` や別の種類のファイルは断ります。

### 通信データの容量制限

Worker は受信中に実際のバイト数を数えます。JSON は UTF-8 で送ってください。上限を超えると HTTP 413、JSON や UTF-8 の形式が正しくない場合は HTTP 400 を返します。

| 対象 | 1 回の上限 |
|---|---:|
| 利用記録 | 4 KiB |
| 会話の開始・再接続 | 96 KiB（うち SDP は 64 KiB） |
| ごみ箱への移動・復元・完全削除 | 256 KiB |
| 履歴 AI | 512 KiB |
| 日記・録画の完了要求 | 1 MiB |
| R2 の文字ファイル | 5 MiB |
| 録画の各パート | 10 MiB |

録画の上限はパートごとに適用します。OpenAI と Access 公開鍵配信からの JSON 応答は 4 MiB を上限とします。R2 の動画再生にはこの JSON 制限は適用されません。

## 認証

Worker は、画面を配信する前と API を処理する前に、Cloudflare Access のログイン情報（`Cf-Access-Jwt-Assertion`）の署名、発行元、対象、有効期限を検証します。画面には、ほかのサイトへの埋め込みと、このアプリのもの以外のスクリプトを断るヘッダー（Content-Security-Policy など）を付けます。外部のスクリプトや画像を足すときは、`worker/src/index.ts` の `secure` も直してください。Access の設定が足りなければ HTTP 503、ログイン情報がないか無効なら HTTP 401 を返します。

Access の公開鍵はチームごとに取得し、同じ Worker 実行環境で同時に届いた取得要求をまとめます。既知の鍵のキャッシュは 10 分未満に限ります。取得失敗を 503、タイムアウトを 504 とし、期限を過ぎたキャッシュは使いません。認証情報が無効な場合だけ 401 と再ログイン用のヘッダーを返します。

## 端末の控えのしくみ

R2 送信待ちのファイルは、`public/pending.mjs` と `pending-*.mjs` が IndexedDB に保存します。利用には IndexedDB と Web Locks が必要です。操作方法は [GUIDE.md](GUIDE.md#ページを閉じた後に送信待ちファイルを復元する) にあります。「旧形式」は、識別子やチェックサムを記録する前の版で保存した控えを指します。

**保存**

- 録画は、ブラウザーから約 1 秒ごとに届く断片を順番に書き込みます。待機量が 16 MiB を超えそうな場合や空き容量が不足した場合は、その動画の途中保存だけを止めます。
- 会話中の下書きは、発話に応じて約 1 秒ごとと、タブが非表示になったときに更新します。字幕は録画の停止・分割時、文字起こしは会話終了時に確定します。
- 録画の断片は最大 1 MiB ずつ、文字起こしと字幕は UTF-8 の本文全体の SHA-256 を記録します。計算に失敗した断片は 1 回だけ再試行し、それも失敗したら、最初に失敗した断片の番号を記録して保存を続けます。
- 録画には、各断片にチェックサムが必要だという記録も残します。確定版が作られずにチェックサムがすべて失われた場合も、この記録があれば欠落を検出できます。

**照合**

- 分割保存した動画は、保存先の番号と断片に記録された番号が 1 から続いていること、件数と合計容量、記録があれば累積容量も確かめます。
- 下書きは本文を、未完了の録画は全断片の番号・容量・内容を、一覧を取得した時点と比べます。更新日時が同じでも比べます。動画は最大 1 MiB ずつ読み出します。
- 旧形式の確定版は、一覧を開いた時点の内容と比べます。一括再送では事前と送信直前の 2 回照合し、復元一覧からの再送では送信後にも照合します。
- 録画に文字データが入っている場合や、全体または断片が空の場合は「不一致」とします。

**一括再送**

- 開始時に選択した全件のロックを取り、全件を照合してから 1 件目を送ります。使用中・変更・破損が 1 件でもあれば送りません。送信中も 1 件ずつ直前に確認します。
- 選択と送信順は sessionStorage に保存します。動画や本文は含みません。識別子・更新日時・容量が一致する確定版だけ、再読み込み後に選択を戻します。旧形式は戻しません。

**送信後の削除**

- R2 の保存完了を確認すると、送信済みの印を記録してから、控えと印をまとめて削除します。削除に失敗しても送信は成功として数えます。
- 印には送信した版の識別子を記録し、印の記録時と削除時に版を確かめます。送信中に別の版に変わっていれば、新しい版を残します。旧形式では内容を比べ、変更を検出したか読み取れなければ削除しません。
- 端末が印の書き込みも削除も拒否した場合、送信済みの扱いはそのタブだけで有効です。
- 保存キーの形式を判別できないデータは削除せず、一覧の上に除外件数を表示します。
- 送信の完了は BroadcastChannel で別のタブに伝えます。渡すのは控えの識別子だけです。

**検出できないこと**

- チェックサムは控えと同じ端末にあるため、両方が書き換えられると検出できません。
- 照合の後に、アプリのロックを通さずに IndexedDB を直接書き換えた場合は、検出できないことがあります。
- 識別子のない送信済みの印だけでは、後から同名の控えに差し替わったかどうかを判断できません。重複送信を防ぐため、送信済みとして扱います。

## 試験

```bash
cd worker
npm ci
npm run typecheck
npm test
```

`npm test` は、偽のブラウザー（happy-dom と fake-indexeddb）と偽のサーバーで、画面の動き、保存、認証、設定、作業日記を確かめます。Access の検証には、一時鍵と模擬の公開鍵配信を使います。OpenAI や Cloudflare にはつながず、料金はかかりません。Node.js 22.19.0 以上が必要です。本物のブラウザーの代わりにはならないので、デプロイ後の確認は別に行ってください。

`npm test` には [モジュールの依存関係の検査](worker/test/architecture.test.mjs) も含まれます。会話画面と履歴画面の HTML から参照をたどり、読み込み漏れと循環参照を検出します。esbuild は検査時だけ使い、配信用のファイルは生成しません。

`npm run test:folders` は Miniflare でローカルの Worker、SQLite ベースの Durable Objects と R2 を起動し、5 MiB の同時保存、完全削除、再送拒否を確認します。本番のリソースは使用しません。

### Chrome で録画と復元を試験する

Google Chrome をインストールした環境で、上記の依存関係を入れた後、`worker` ディレクトリで実行します。

```bash
npm run test:browser
```

Playwright から一時プロファイルの Chrome をヘッドレスで起動します。映像と音声はテスト用に生成し、マイクやデスクトップを取得しません。通話相手・設定・R2 の応答は模擬し、ページの通信はテスト内で処理します。

- 録画・字幕・文字起こしを保存中に通信断を再現し、別タブからの同時操作を防げること、再読み込み後にプレビューと一括再送ができること、元のタブに結果が反映されることを確認します。再送した動画も Chrome で再生します。
- 復元した動画で字幕を検索し、選んだ発言から再生できること、再生中の発言が強調されること、録画中にタブを閉じた場合は下書きの字幕を確認できることを試験します。
- 文字起こしの本文検索で全角の英字を半角でも探せること、記号を文字どおりに検索できること、閉じた後に検索語が残らないことを確認します。
- 復元一覧で字幕と文字起こしに絞り込めること、再読み込みで選択と送信順が戻ること、オフライン中は一括再送が無効になり、接続復帰後も選択を保持して手動で容量順に再送できることを確認します。
- 送信順の最後の動画だけを別タブで使用中にして、一括再送が 1 件目の送信前に停止することと、使用終了後に再試行できることを確認します。
- 動画の途中の断片が欠けた場合と、同じ容量の別内容に変わった場合に一括再送を試し、送信前に停止すること、動画の控えを残して字幕だけを再送できることを確認します。
- チェックサムの計算失敗を再現し、録画中のタブを閉じた後でも「照合不可」で絞り込み、警告を確認してダウンロードできることを試験します。
- 旧形式の動画を削除する前の照合を停止し、控えが残ることを確認します。さらに別タブから動画の末尾だけを変更し、同じ容量でも一括再送を開始せず、変更分の選択が外れることを確認します。
- 録画中にタブを閉じ、別タブで未完了の動画と下書きをダウンロードできることを確認します。

合成映像と模擬統計を使って、CPU 制限の検出と解除に応じて録画を継続したまま同時配信が 15 → 8 → 15 fps に戻ること、Chrome の WebRTC 送信設定が軽量化後に元へ戻ることと、取得映像と録画が維持されることを確認します。合成映像でタブ・ウィンドウ・画面全体の切り替え、全画面の許可と取り消し、警告表示、取得解像度、映像・録画の停止を試験します。実際の OS の選択画面、本番の Cloudflare Access 設定、実際の R2 への書き込み、OpenAI との通話はこの試験の対象外です。

## 課題と、確かめていない点

**作りの上での注意**

1. **このページを裏のタブにしたとき**：声は聞こえ続けますが、字幕は見えません。別のウィンドウで横に並べるか、「小窓を出す」を使ってください。裏のタブではブラウザーがタイマーを間引くので、映像の自動休止・再開の判断と、文字起こしの自動保存が遅れることがあります。録画は MediaRecorder が録るので、裏のタブでも止まらないはずです（下の未確認の点）。
2. **フォルダへの保存の仕組み**：Chrome は、書き込み中のファイルを別の場所にためておき、閉じたときに本来のファイルに置き換えます。そのため、録画を区切る前にブラウザーが落ちると、その録画は残らないことがあります。自動分割で仕上げたファイルは残りますが、書き込み中のファイルは失われる可能性があります。録画や文字起こしを保存し終える前にページを閉じようとすると、確認が出ます。
3. **録画のファイル**：webm は、1 秒ごとのかけらをつなげた形なので、プレーヤーによっては長さが表示されなかったり、シークしにくかったりします。mp4 で録れるかはブラウザーしだいです（このページは mp4 を先に試します）。
4. **画面の読み違い**：公式の発表でも、ライブ映像では「小さな文字を読み違える」「飛ばした手順を済んだと言う」ことがあるとされています。「右上の歯車ですね？」のように確かめながら使う前提です。文字が小さいときは、共有したタブを Ctrl と ＋ で拡大してください。
5. **調べる先の絞り込み**：Web 検索の `filters.allowed_domains` は、Responses API の Web 検索で使える設定として公式に書かれています。GPT-Live の調べもの（delegation）の中で使えるとまでは書かれていません。受け付けられなかったときは画面に出るので、「Web 全体」にしてください。用意した組み合わせのドメイン（kintone・AWS・Cloudflare・Google・Microsoft・Apple）は、よく知られた公式サイトを選んだもので、ひとつずつ検索で試してはいません。
6. **作業日記**は約 24,000 字・400 件を上限に分割し、各部を独立して要約します。抜けや言い換えがあり、前の部の TODO が後で解決している場合もあります。最後の部や文字起こしと照合してください。出力が途中で切れたときは、画面と `diary.md` の該当部分に、途中までであることを書きます。

**本物の環境で試すときの確認項目**

機密情報を含まない試験用の会話で確認してください。

- 「時間で分割しない」で累積 400 MiB を超えて録画し、各ファイルを再生できること、つなぎ目の映像・音声・字幕が合うこと。PC だけと R2 だけの両方で試します。
- PC と R2 の両方に保存する設定で R2 が失敗したとき、「R2に再送信」で保存が完了すること。
- 録画中に Access のログインが切れたとき、同じ利用者が再ログインすると保存が続くこと、別の利用者の保存先には送られないこと。
- 損失のある回線で、画質が下がった後に戻り、画面の文字を読み取れること。
- 画面とカメラの同時共有を長く続けたときの発熱、消費電力、録画の音ずれ。スリープからの復帰、USB 機器の抜き差しも試します。
- NVDA や VoiceOver で、通話中の通知が声の妨げにならないこと。

**確かめたこと（この環境で）**

- 型チェック、`wrangler deploy --dry-run`（wrangler 4.176.0）でのビルド。
- `npm test`（偽のブラウザーと偽のサーバー）：会話の開始・つなぎ直し・終了、録画と保存、日記、履歴、削除、認証、上限、マイクが外れたとき、つけっぱなしの終了など。
- 本物の Chrome（ヘッドレス。OpenAI の代わりに手元の偽の相手、R2 の代わりにメモリを使用）：画面の読み込みとヘッダー、会話の開始、タブの共有、mp4 での録画と保存、マイクのつなぎ直し、終了、履歴での再生、字幕からのシーク（短い mp4 と webm）、画像の切り出し、記録の削除。

## 参考（公式）

- [Cloudflare の OpenAI バインディング](https://developers.cloudflare.com/workers/configuration/federated-credentials/openai/)
- [R2 のマルチパート（Workers から）](https://developers.cloudflare.com/r2/api/workers/workers-multipart-usage/)
- [R2 のマルチパートの制限（5 MiB 以上、最後以外は同じ大きさ、7 日で片付け）](https://developers.cloudflare.com/r2/objects/upload-objects/#multipart-upload-details)
- [GPT-Live のセッション管理](https://developers.openai.com/api/docs/guides/live-conversations)
- [GPT-Live の委任（調べもの）](https://developers.openai.com/api/docs/guides/live-delegation)
- [Web 検索の範囲の絞り込み（`filters.allowed_domains`）](https://developers.openai.com/api/docs/guides/tools-web-search)
- [GPT-Live-1.2 の発表（ライブ映像の注意点）](https://openai.com/index/introducing-gpt-live-1-2/)
- [画面共有（`getDisplayMedia`）](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia)
- [フォルダの選択（`showDirectoryPicker`）](https://developer.mozilla.org/en-US/docs/Web/API/Window/showDirectoryPicker)
