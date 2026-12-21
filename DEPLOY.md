# 画面コーチを自分の Cloudflare に設置する

[概要](README.md) · [すでに設置済みの方](#update) · [困ったとき](#うまくいかないとき) · [削除する](#後片付け)

初めての方は、**自分だけがログインできるページを作り、短い会話を試す**ところから始めましょう。作業は PC で行います。アプリを使うだけの方は [使い方](GUIDE.md) をご覧ください。

## 最初に知っておくこと

「デプロイ」は、手元のアプリを Cloudflare に送り、ブラウザーで使えるようにする作業です。今回は 2 回行います。1 回目でアプリ専用の番号（Worker ID）が発行されます。その番号で OpenAI と接続する設定を作り、2 回目で設定を反映します。

ログインの設定が 2 か所あります。何を許可するかが違います。

| 設定する場所 | 誰を確認する？ | この手順で行うこと |
|---|---|---|
| Cloudflare Access | ページを開く人 | 自分だけを許可し、他の人が通話できないようにします。 |
| OpenAI の OIDC 設定 | OpenAI を呼び出す Worker | 今回作る Worker にだけ、指定したプロジェクトで AI を使う権限を与えます。 |

OIDC はサービス同士で身元を確認するための仕組みです。Cloudflare が Worker の身元を示す短時間だけ有効な証明を発行し、OpenAI が確認します。自分で証明書を作ったり、OpenAI API キーをファイルに書いたりする必要はありません。

### 始める前のチェック

- [ ] [Cloudflare](https://dash.cloudflare.com/) にログインでき、Workers の作成と Access の設定ができます。初めてなら [Zero Trust の初期設定](https://developers.cloudflare.com/cloudflare-one/setup/) でチーム名を決め、ログイン方法を用意してください。
- [ ] [OpenAI Platform](https://platform.openai.com/) で利用する組織とプロジェクトを選び、API の課金設定とモデルの利用可否を確認しました。既定は会話用の `gpt-live-1.2` と検索・日記用の `gpt-6.3-astra` です。
- [ ] OpenAI の組織設定で **Workload Identity Provider** とサービスアカウントの対応付けを管理できます。項目が見つからないときは、先に組織の管理者に [手順 5](#openai) の設定を依頼できるか確認してください。
- [ ] PC に [Node.js](https://nodejs.org/ja/download) の新しい LTS 版（22.19.0 以上）、Chrome または Edge、テキストエディターを用意しました。

**料金について**　会話や日記の作成には OpenAI API の料金がかかります。Cloudflare の利用料も契約と使用量によって変わります。先に [OpenAI の料金](https://openai.com/api/pricing/) と [Cloudflare の料金](https://developers.cloudflare.com/workers/platform/pricing/) を確認してください。PC 保存だけなら R2 は不要です。利用回数や時間を制限したい方は [D1](#d1) も設定します。

## 作業の順番

[1. 準備](#prepare) → [2. 最初のデプロイ](#first) → [3. ID を確認](#ids) → [4. ログイン](#access) → [5. OpenAI](#openai) → [8. 設定の反映](#deploy) → [9. 動作確認](#verify)

最小構成なら手順 6 と 7 を飛ばせます。途中で控える値は以下の 6 個です。自分の PC のメモに控え、公開するファイルには書かないでください。

| 値 | 調べる手順 | 使う場所 |
|---|---|---|
| アカウント ID（32 文字） | 3 | OpenAI の Issuer URL |
| Worker ID | 3 | OpenAI のマッピングの `sub` |
| チームドメイン（`<チーム名>.cloudflareaccess.com`） | 4 | `wrangler.jsonc` の `ACCESS_TEAM_DOMAIN` |
| AUD（Application Audience Tag） | 4 | `wrangler.jsonc` の `ACCESS_AUD` |
| Identity Provider ID | 5 | `wrangler.jsonc` の `identity_provider_id` |
| サービスアカウントの ID | 5 | `wrangler.jsonc` の `service_account_id` |

<a id="prepare"></a>

## 1. 準備する

### ファイルをダウンロードする

1. GitHub の **Code → Download ZIP** を選び、ZIP を展開します。Git を使う方はリポジトリをクローンしても構いません。
2. `README.md`、`public`、`shared`、`worker` が並ぶフォルダを開きます。`worker` だけを取り出すと、画面のファイルをデプロイできません。
3. このフォルダでターミナルを開きます。例として VS Code では「ファイル → フォルダーを開く」でこのフォルダを選び、「ターミナル → 新しいターミナル」を押します。

ここからは枠の中のコマンドを **1 行ずつ** 貼り付け、Enter を押します。エラーが出たらその行で止まり、次の手順へ進む前に原因を確認してください。

```sh
node --version
npm --version
cd worker
npm ci
npm run typecheck
```

`npm ci` はこのプロジェクトで使うツールを揃えます。`typecheck` がエラーなく終われば準備完了です。**これ以降はすべて `worker` フォルダで実行**します。ターミナルを開き直したら `package.json` が見える場所に移動してください。

### 自分用の設定ファイルを作る

`worker` の中で [wrangler.example.jsonc](worker/wrangler.example.jsonc) を複製し、コピーの名前を `wrangler.jsonc` にします。次のコマンドでも複製できます。既存の設定は上書きしません。

```sh
node -e "const fs=require('node:fs'); fs.copyFileSync('wrangler.example.jsonc','wrangler.jsonc',fs.constants.COPYFILE_EXCL)"
```

`EEXIST` が出たら設定ファイルがすでにあります。削除せず、中身を確認してください。既存環境の更新は [更新手順](#update) に進みます。

以降、編集するのは **`worker/wrangler.jsonc`** です。末尾が `.txt` にならないようにします。`//` で始まる行は説明や無効な設定です。初回はそのまま使います。自分用の設定は `.gitignore` で Git の対象から外しています。

### Cloudflare にログインする

`wrangler` はアプリを送る道具、`cf` は Worker の ID を調べる道具です。ログインはそれぞれ必要です。ブラウザーが開いたら同じ Cloudflare アカウントで許可し、ターミナルに戻ります。

```sh
npx wrangler login
npx wrangler whoami
npx cf auth login
npx cf auth whoami
npx cf accounts list
```

初回は `npx` が [Cloudflare CLI（cf）](https://developers.cloudflare.com/cf/get-started/) のインストールを尋ねることがあります。パッケージ名を確認します。Wrangler に `cf` の案内が出ても、このプロジェクトのデプロイには Wrangler を使います。

アカウントが複数ある場合だけ、以下の「自分のアカウントID」を実際の値に置き換えて指定します。ターミナルを閉じたら再設定してください。

- macOS・Linux では `export CLOUDFLARE_ACCOUNT_ID="自分のアカウントID"`
- Windows PowerShell では `$env:CLOUDFLARE_ACCOUNT_ID="自分のアカウントID"`

<a id="first"></a>

## 2. 1 回目のデプロイをする

[Workers & Pages](https://dash.cloudflare.com/) を開き、同じアカウントに `gpt-live-tab-share` という Worker がないか確認します。別のアプリが同じ名前なら、上書きを避けるため `wrangler.jsonc` の先頭にある `name` を変えてください。この先も変更後の名前を使います。

まず、アップロードせずに組み立てられるかを確認します。

```sh
npx wrangler deploy --dry-run
```

`env.ASSETS` と `env.FOLDERS` が表示され、エラーがなければ、次の 1 行で Cloudflare に送ります。`FOLDERS` は同じ会話への保存が重ならないよう調整する仕組みです。D1 や R2 を使わない場合もそのまま残します。

```sh
npx wrangler deploy
```

初めて `workers.dev` のサブドメインを尋ねられたら、画面の案内に沿って設定します。最後に表示された `https://gpt-live-tab-share.…workers.dev` のような URL を控えます。

**この段階では 503 で正常です。** URL はできますが、ログイン設定が空なので Worker がページと API へのアクセスを止めています。設定済みの Access があれば先にログインを求められる場合があります。保護を解除せず次へ進みます。

<a id="ids"></a>

## 3. Worker ID とアカウント ID を調べる

### Worker ID

```bash
npx cf workers get gpt-live-tab-share
```

`gpt-live-tab-share` は `wrangler.jsonc` の `name` です。名前を変えたなら、その名前を指定します。`cf` は `wrangler.jsonc` を読まないので、名前は省けません。

結果は JSON で、**`id` の値が Worker ID** です。たとえば次のような形です（値は見本で、ほかの項目は省いています）。

```json
{
  "id": "0123456789abcdef0123456789abcdef",
  "name": "gpt-live-tab-share"
}
```

`jq` があれば、OpenAI に入れる形をそのまま出せます。

```bash
npx cf workers get gpt-live-tab-share | jq -r '"worker:" + .id'
```

Worker ID は、次のものとは別です。取り違えると、OpenAI に断られます。

| 似ているもの | 違い |
|---|---|
| Worker の名前（`gpt-live-tab-share`） | `sub` には使えない |
| デプロイのときに出る Version ID | デプロイのたびに変わる |
| アカウント ID | 同じアカウントの Worker で共通。Issuer URL に使う |

Worker ID は、デプロイし直しても名前を変えても変わりません。**Worker を削除して作り直すと、同じ名前でも新しい ID になる**ので、OpenAI のマッピングも直す必要があります。

### アカウント ID

```bash
npx cf accounts list
```

使うアカウントの `id`（32 文字）です。Cloudflare のダッシュボードなら、**Workers & Pages** の **Account Details** にもあります。

<details>
<summary>Worker ID が見つからないときの調べ方</summary>

### `cf` のコマンド早見表

| コマンド | 分かること |
|---|---|
| `npx cf auth whoami` | ログイン中のユーザーと認証の状態 |
| `npx cf accounts list` | アカウントの一覧と ID |
| `npx cf workers list` | Worker の一覧。名前が分からないときに使う |
| `npx cf workers get <名前か ID>` | Worker 1 つの詳細（Worker ID） |
| `npx cf zero-trust organization get` | Zero Trust の設定。`auth_domain` がチームドメイン |
| `npx cf zero-trust access applications list` | Access のアプリの一覧。`aud` が AUD |
| `npx cf d1 list`／`npx cf r2 buckets list` | D1／R2 のバケットの一覧 |
| `npx cf cli search "<英語でやりたいこと>"` | 使えるコマンドを探す |

この表のコマンドは情報を読むだけで、設定は変えません。多くのコマンドは `--dry-run` を付けると、送る内容だけを表示します。ほかの使い方は、`npx cf workers get --help` のように調べられます。

### `cf` で調べられないとき

| 起きること | 確かめること |
|---|---|
| 認証のエラー | `npx cf auth whoami`。だめなら `npx cf auth login --force` |
| Worker が見つからない | 手順 2 のデプロイが済んでいるか、名前とアカウントが合っているか（`npx cf workers list`） |
| 別のアカウントの結果が出る | `CLOUDFLARE_ACCOUNT_ID` を指定する |
| 別の道具の `cf` が動く | `npm install --global cf` で入れ、`cloudflare workers get …` と打つ（同じコマンドの別名） |

`cf` を使わずに、Cloudflare の API でも調べられます。Worker を読める API トークンが必要です。

```bash
curl "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/workers/gpt-live-tab-share" \
  --header "Authorization: Bearer $CLOUDFLARE_API_TOKEN" | jq -r '.result.id'
```

API の応答では `.result.id`、`cf` の出力では `.id` と、場所が違います。

</details>

<a id="access"></a>

## 4. Cloudflare Access で守る

Access は、許可した人だけをログインさせる仕組みです。このアプリでは**必須**で、Worker 側でもログイン情報（JWT）を毎回検証します。

1. Cloudflare のダッシュボードで **Workers & Pages** を開き、手順 2 で作った Worker（既定名は `gpt-live-tab-share`）を選びます。
2. **Access** タブの **Protect this Worker behind Access** を押します。
3. 対象は **All traffic** を選びます。**Previews only** では本番の URL が守られません。
4. **Authentication policy** で、ログインを許可する人を選びます。**Cloudflare account** なら、このアカウントのメンバーだけです。
5. **Apply Access** を押します。

作成されたアプリを **Zero Trust → Access controls → Applications** で開き、利用者を確認します。自分だけで試す場合は、許可するポリシーの **Include → Emails** に自分のアドレスを指定し、他に広い範囲を許可するルールが残っていないか確認します。許可した人が使う OpenAI の料金は設置者のプロジェクトに発生します。

続いて、2 つの値を控えます。

| 値 | ダッシュボードでの場所 | `cf` で調べる |
|---|---|---|
| AUD | **Zero Trust** → **Access controls** → **Applications** → アプリの **Edit** → **Additional settings** の **Application Audience (AUD) Tag** | `npx cf zero-trust access applications list` の `aud` |
| チームドメイン | **Zero Trust** → **Settings** のチーム名に `.cloudflareaccess.com` を付けたもの | `npx cf zero-trust organization get` の `auth_domain` |

たとえばチーム名が `my-team` の場合は `my-team.cloudflareaccess.com` と控えます。Worker の URL と取り違えないようにしましょう。AUD は、アプリを削除して作り直すと変わります。

シークレットウィンドウで手順 2 の URL を開き、ログインを求められることを確認します。ログインせずに Worker の 503 が直接出る場合は、対象の Worker と **All traffic** を確認してください。ログイン後の 503 は、手順 8 まで正常です。

<a id="openai"></a>

## 5. OpenAI 側を設定する

API キーの代わりに、「この Cloudflare アカウントの、この Worker」を信頼するよう OpenAI に登録します。

[Cloudflare の OpenAI 接続ガイド](https://developers.cloudflare.com/workers/configuration/federated-credentials/openai/) も参照できます。`<…>` の部分は山かっこごと手順 3 の値に置き換えます。

### 5-1. プロバイダーを作る

OpenAI の **Organization Settings** → **Security** → [**Workload Identity Provider**](https://platform.openai.com/settings/organization/security/workload-identity-provider) で作ります。同じ Cloudflare アカウント用のものがすでにあれば、それを使えます。

| 項目 | 値 |
|---|---|
| Issuer URL | `https://oidc.cloudflare.com/accounts/<アカウント ID>/federated` |
| Audience | `https://api.openai.com/v1` |

Issuer URL の末尾の `/federated` を省かないでください。省いた URL を信頼すると、許可の範囲が意図せず広がります。

### 5-2. マッピングを作る

マッピングは「どの Worker に、どのプロジェクトの権限を使わせるか」を決める設定です。対象プロジェクトのサービスアカウント（アプリ専用の利用者）を選び、次の条件を指定します。

| 項目 | 値 |
|---|---|
| `sub` | `worker:<Worker ID>`（完全一致。ワイルドカードは使わない） |
| `execution` | `deployed`（プレビュー版からは使えなくなる） |
| サービスアカウント | この Worker 用に新しく作るのがおすすめ。**同じサービスアカウントで、この `sub` に一致する有効なマッピングは 1 つだけ**にする |
| Permissions | モデル一覧の読み取り（`GET /v1/models`）、通話の作成（`POST /v1/live/sessions`）、回答の作成（`POST /v1/responses`）に必要な権限を確認します。 |

**混同しやすい値**　手順 4 の AUD は Cloudflare がログイン先を確認する値です。ここで OpenAI に登録する Audience は `https://api.openai.com/v1` です。また、`sub` の先頭の `worker:` は残してください。

### 5-3. 2 つの ID を写す

| `wrangler.jsonc` の項目 | OpenAI での場所 |
|---|---|
| `identity_provider_id` | プロバイダー一覧の **Identity Provider ID** |
| `service_account_id` | プロバイダーを開き、**Edit mapping** を押した画面の、読み取り専用の **Service account** 欄 |

マッピングの ID やサービスアカウントの名前ではありません。先頭の文字も含めて、表示どおりに写します。

ここまでで [最初の表](#作業の順番) の 6 個が揃います。PC 保存だけで試し、日次上限を使わない場合は [手順 8](#deploy) に進みます。

<a id="d1"></a>

## 6. （任意）D1 を作る

D1 は利用時間や回数を記録するデータベースです。1 日の上限と管理画面を使うときに必要です。**D1 がないと、`DAILY_MAX_MINUTES` などの上限は効きません。**

```bash
npx wrangler d1 create gpt-live-tab-share
```

表示された `database_id` を `wrangler.jsonc` の `<database_id>` と入れ替え、`d1_databases` の 3 行の先頭から `//` を外します。テーブルは、最初に使うときに Worker が作ります。

```jsonc
  "d1_databases": [
    { "binding": "DB", "database_name": "gpt-live-tab-share", "database_id": "<database_id>" }
  ],
```

コマンドが `wrangler.jsonc` への追記をすすめてきたときは、`binding` を必ず `DB` にし、同じ設定が二重にならないようにしてください。

### デプロイ前に日次上限を点検する

`worker` ディレクトリで実行します。どちらもローカルの `wrangler.jsonc` の既定環境だけを読みます。デプロイや外部への接続は行いません。

- `npm run check:limits` は上限の設定値を表示します。D1 が任意で未設定の場合や上限が 0 の場合は警告し、形式の誤りや必須の DB がない場合は終了コード 1 を返します。
- `npm run check:limits -- --strict` は DB のバインディング、`"REQUIRE_D1": "true"`、通話時間・会話回数・履歴 AI 等の全項目に正の整数の上限があることを求めます。未指定の上限は Worker の既定値を使います。条件を満たさない場合は終了コード 1 を返します。

DB の実在、接続権限、別の環境やデプロイ時の上書きは判定できません。デプロイ後は管理画面で適用範囲と上限値を確認してください。D1 を必須にして未設定の場合、開始画面で「はじめる」が無効になります。設定の修正後にページを再読み込みしてください。

既存のデータベースを使う場合は [移行手順](#migration) を先に確認します。管理者の登録は初回ログイン後に [管理者設定](#admin) で行います。

<a id="r2"></a>

## 7. （任意）R2 のバケットを作る

録画や文字起こしを R2 にも残すときに必要です。パソコンのフォルダだけに残すなら要りません。

R2 は録画などを保管する場所です。Cloudflare のダッシュボードで R2 を有効にし、利用条件を確認してください。バケット（保存用の入れ物）は非公開のまま使います。例では次の名前で作ります。

```bash
npx wrangler r2 bucket create gpt-live-recordings
```

`wrangler.jsonc` の `r2_buckets` の 3 行の先頭から `//` を外します。別の名前で作った方は `bucket_name` も合わせます。

```jsonc
  "r2_buckets": [
    { "binding": "STORE", "bucket_name": "gpt-live-recordings" }
  ],
```

- `binding` は必ず `STORE` にします。
- 既存のバケットも使えます。Worker が書くのは `STORE_PREFIX`（既定は `live-tab-share/`）の下だけです。
- 録画は大きくなるので、保存料金と、不要になったものの削除に気をつけてください。大きな録画は小さな断片に分けて送信します。送信を中止するとアプリは断片の破棄を試みますが、通信断などで残ることがあります。

**未完了の録画を自動で片付ける設定**　Cloudflare の R2 で対象バケットの **Settings → Object Lifecycle Rules** を開きます。未完了のマルチパートアップロードを中止するルール（既定は 7 日）が有効で、保存先の接頭辞（既定は `live-tab-share/`）を含むか確認します。保存済みのファイルを削除するルールと取り違えないようにしてください。[R2 のライフサイクル設定](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)

<a id="deploy"></a>

## 8. 2 回目のデプロイをする

手順 1 の `worker/wrangler.jsonc` を開き、次の 2 か所を編集して保存します。ファイル全体は置き換えません。

1. `federated_credentials` から末尾の `],` までの **8 行** の先頭にある `//` を外し、手順 5 の ID を 2 つ入力します。
2. `vars` の末尾にある `ACCESS_TEAM_DOMAIN` と `ACCESS_AUD` の空の引用符の中に、手順 4 の値を入れます。ほかの設定は残します。

```jsonc
  "federated_credentials": [
    {
      "binding": "OPENAI",
      "provider": "openai",
      "identity_provider_id": "<Identity Provider ID>",
      "service_account_id": "<サービスアカウントの ID>"
    }
  ],
  // （中略）
  "vars": {
    // （ほかの値はそのまま）
    "ACCESS_TEAM_DOMAIN": "<チーム名>.cloudflareaccess.com",
    "ACCESS_AUD": "<AUD>"
  }
```

たとえばチーム名が `my-team` の場合、該当行は `"ACCESS_TEAM_DOMAIN": "my-team.cloudflareaccess.com",` です。`<…>` が有効な行に残っていないこと、引用符とカンマを消していないことを確認します。D1 と R2 を使わない場合、それぞれの設定行には `//` を残します。

```sh
npx wrangler deploy --dry-run
```

**今回は `env.OPENAI` が必要です。** `env.ASSETS` と `env.FOLDERS`、設定した場合だけ `env.DB` と `env.STORE` も確認してください。ここでは ID の正しさまでは確認できません。エラーがなければ反映します。

```sh
npx wrangler deploy
```

<a id="verify"></a>

## 9. 確認する

### 9-1. 守られているか

ログインしていないシークレットウィンドウで、次の 3 つを開きます。どれもログイン画面になるか、断られれば正常です。

- `https://<Worker のホスト名>/`
- `https://<Worker のホスト名>/admin.html`
- `https://<Worker のホスト名>/api/check`

### 9-2. ログインして OpenAI との接続を確認する

通常のブラウザーで許可したアカウントを使ってログインし、同じ URL の末尾に `/api/check` を付けます。文字だけの画面が表示されれば、次の項目を探してください。この確認では AI に回答を生成させません。

| 項目 | 期待する値 |
|---|---|
| `ok` | `true`（トークンの交換と、モデル一覧の取得に成功） |
| `liveModelListed`・`backendModelListed`・`diaryModelListed` | `true`（使うモデルが一覧にある） |
| `db` | D1 をつないだなら `true` |
| `store` | R2 をつないだなら `true` |

`ok` が `true` でも、会話や日記を作る権限までは確認できません。`…Listed` が `false` なら、表示されたモデル名と利用中の OpenAI プロジェクトで使えるモデルを確認します。D1 と R2 を省略した場合、`db` と `store` は `false` で正常です。

### 9-3. 短い会話を試す（API 利用料がかかります）

[最初の会話](GUIDE.md#最初の会話) に沿って、機密情報のないタブを 1 つ共有します。声で質問し、画面についての返答が聞こえたら「おわる」を押します。録画した場合は保存先で開いてみてください。

**これで基本の設置は完了です。** あとから [上限やモデルの変更](#vars)、[管理者の登録](#admin)、[保存と再接続の詳しい確認](#checks) ができます。

## うまくいかないとき

| 困っていること | 最初に試すこと |
|---|---|
| `node` や `npm` が見つからない | Node.js をインストール後、ターミナルを開き直します。PowerShell でスクリプトの実行が拒否される場合は `npm.cmd` と `npx.cmd` を使えます。 |
| `package.json` が見つからない | 展開したフォルダの中の `worker` に移動します。 |
| 設定が読み込まれない | `worker/wrangler.jsonc` の名前と保存場所を確認します。サンプルだけを編集していないか確認してください。 |
| 1 回目のデプロイ後に 503 | [手順 3](#ids) に進みます。2 回目の後も続く場合は下の表を確認します。 |
| 管理画面だけ 403 | 初期設定では管理者はいません。D1 を使う場合は [管理者を登録](#admin) します。 |

### デプロイできない

| 表示 | 原因と対処 |
|---|---|
| `Malformed parameter … [code: 10077]` | `federated_credentials` が仮の値のまま。1 回目はブロックごとコメントアウトし、2 回目は本物の ID にする |
| 認証や権限のエラー | `npx wrangler whoami` でアカウントを確かめ、`npx wrangler login` をやり直す |

### ページや API が開けない

| 状態 | 原因と対処 |
|---|---|
| 503「ACCESS_TEAM_DOMAIN と ACCESS_AUD を設定してください」 | 値が空。手順 4 の値を入れてデプロイし直す |
| 401「Cloudflare Access の認証を確認できません」 | Access のログイン画面が出ないなら、対象が **All traffic** か確かめる。ログイン後も出るなら、AUD とチームドメインを見直す |
| 503 `ACCESS_KEYS_UNAVAILABLE` または 504 `ACCESS_TIMEOUT` | ログインを確認する鍵の取得に失敗したか、時間がかかっています。少し待って再試行してください。続く場合は `ACCESS_TEAM_DOMAIN` と Cloudflare の稼働状況を確認します。 |
| Access の画面で断られる | ポリシーで、そのユーザーが許可されていない |

AUD とチームドメインが正しくても、ログイン後に 401 が続くときは、**Zero Trust** → **Access controls** → **Applications** で、Worker のホスト名全体を対象にした **Self-hosted** のアプリを作り、その AUD に替えて試してください。

### バインディングで断られたとき

`/api/check` の `code` で見分けます。

| `code` | 原因と対処 |
|---|---|
| `OPENAI_NOT_CONFIGURED` | `federated_credentials` がコメントアウトされたまま。戻してデプロイし直す |
| `openai_exchange_denied` | Issuer URL（末尾の `/federated`）、Audience、`sub` の Worker ID、`execution` を見直す。一致する有効なマッピングが 1 つだけかも確かめる。Worker を作り直したなら、`npx cf workers get` で ID を調べ直す |
| `openai_config_invalid` | `identity_provider_id` か `service_account_id` が違う。手順 5-3 をやり直す |
| `openai_path_not_allowed` | バインディングでは使えないパスを呼んでいる。コードを変えていないか確かめる |
| `openai_host_not_allowed` | 送り先が `https://api.openai.com` ではない。コードを変えていないか確かめる |
| `openai_unavailable` | 一時的な失敗。少し待ってからやり直す |

`code` がなく `status` があるときは、トークンの交換は済んでいて、OpenAI の API が断っています。

| `status` | 確かめること |
|---|---|
| 401 | サービスアカウントとプロジェクト |
| 403 | マッピングの Permissions に必要な操作が含まれているか確認 |
| 404 | そのプロジェクトで、指定したモデルを使えるか |
| 429 | 利用上限、クレジットの残高、レート制限 |

### 詳しい診断とログ

「今回の記録」→「通信・保存の診断」で発生時刻と処理の種類を確認します。ページを再読み込みする前に、未保存ファイルと必要な診断結果を端末に保存してください。

「ログインと設定を確認」は `GET /api/config` の読み取りだけを行います。保存権限や R2・D1・OpenAI への接続成功は保証しません。診断 JSON の `events` は新しい順で時刻は UTC です。HTTP 409 のうち `STORE_CHANGED` は利用者・保存先の変更、`FOLDER_TRASHED` はごみ箱にある記録、`FOLDER_PURGED` は完全削除された記録です。移動済みなら復元後に再送できます。完全削除後は同じ会話への再送が拒否されるため、元のタブでファイルのダウンロードを案内してください。

機密情報を含まないテスト用のデータで操作し、Worker のログで `event` を確認します。ログを共有するときは、URL、リクエストヘッダーや利用者識別子が含まれていないか確認してください。

```bash
npx wrangler tail
```

`wrangler.jsonc` では [Workers Logs の呼び出しログ](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) を `invocation_logs: false` に設定し、アプリのエラーログを有効にしています。反映には再デプロイが必要です。リアルタイムの監視、Access や外部サービスのログ、過去の保存分は別に管理してください。

| ログの event | 確認すること |
|---|---|
| `upstream_slow` | 3 秒以上かかった正常な JSON 応答。処理別に `elapsedMs` の推移を確認 |
| `upstream_timeout` | 応答本文を含めて期限を超過。下記の処理名と待機時間を確認 |
| `upstream_error` | `operation` と `status` から失敗した処理と HTTP ステータスを確認 |
| `binding_error` | `code` を上の [バインディングで断られたとき](#バインディングで断られたとき) の表と照合 |
| `invalid_upstream_response` | 応答の形式や 4 MiB の上限を確認 |
| `d1_failed`、`d1_limits_failed` | D1 のバインディング、権限、テーブルを確認 |
| `d1_ai_reservation_failed` | 日記・履歴 AI の回数を D1 に記録できず、処理を始めていない。D1 の状態を確認 |
| `d1_delete_failed`、`d1_release_failed` | 失敗した AI 処理または通話の予約を D1 から消せなかった。回数が 1 回多く数えられることがある |
| `d1_session_update_failed` | 通話は始まったが、OpenAI のセッション識別子を D1 に記録できなかった |
| `r2_store_failed` | R2 の接続先と保存権限を確認 |
| `access_verification_failed` | ログイン情報の検証中にエラーが発生。Access の設定と、送られたログイン情報を確認 |
| `diary_incomplete` | 日記の出力が上限などで途中で終わった |
| `worker_request_failed` | 想定外のエラーで HTTP 500 を返した。発生時刻と直前の操作を確認 |

Worker の待機時間は Access 公開鍵（`access_keys`）5 秒、モデル一覧（`models`）8 秒、通話接続（`session`）20 秒、日記・履歴 AI（`diary`・`history`）各 150 秒です。期限を超えると中断を要求し、HTTP 504（`ACCESS_TIMEOUT` または `UPSTREAM_TIMEOUT`）を返します。通話接続で `UPSTREAM_TIMEOUT` を受け取った場合、自動再接続を止めます。外部側での中断は保証されません。これらのログには本文、URL、利用者や機器の識別情報を出力しません。

HTTP 413 の場合は [通信データの容量制限](DEVELOPMENT.md#通信データの容量制限) を確認してください。受信中に超過した場合のコードは `BODY_TOO_LARGE` で、`maxBytes` に上限が入ります。本文をそのまま再送しても容量超過は解消しません。

<a id="update"></a>

## 更新・巻き戻し・手元での確認

同じ Worker を更新するときは手順 1〜5 のやり直しは不要です。更新前に手元の `worker/wrangler.jsonc` を非公開の場所に控え、新しい設定例との差分を確認してください。ZIP を別のフォルダに展開した場合は既存の設定をそのフォルダの `worker` にコピーします。旧版からの更新では [移行時の注意点](#既存環境を更新する場合) も確認してください。

`worker` フォルダで `npm ci` を実行し、`npx wrangler whoami` で対象アカウント、設定の `name` で更新先を確認します。

**更新**：コードや設定を変えたら、試験を通してからデプロイします。Worker ID は変わらないので、OpenAI 側の設定はそのままで使えます。

```bash
npm run typecheck
npm test
npx wrangler deploy --dry-run
```

すべて成功してから反映します。

```sh
npx wrangler deploy
```

**巻き戻し**：Worker のコードと設定を前の版に戻します。D1 と R2 の中身は戻りません。手元の `wrangler.jsonc` も変わらないので、次のデプロイの前に直してください。

```bash
npx wrangler deployments list
npx wrangler rollback <version-id>
```

**手元での確認**：`npx wrangler dev` では、Access のログイン情報が付かないため 401 になります。OpenAI のバインディングも手元では動きません。手元では `npm test` を使い、つないだ確認はデプロイした Worker で行ってください。

## 後片付け

**元に戻せない操作です。** 必要な記録を先に手元へ移し、対象のアカウントを `npx wrangler whoami` で確かめてから実行してください。

```bash
npx wrangler delete
```

専用の D1 を作り、利用記録も削除する場合だけ、データベース名を確認して次を実行します。

```sh
npx wrangler d1 delete gpt-live-tab-share
```

Worker を消しても、次のものは残ります。不要なら、それぞれの画面で削除してください。

- R2 の `live-tab-share/` の下の記録（ほかの用途と共用のバケットなら、バケットごと消さないこと）
- Cloudflare Access のアプリ
- OpenAI のマッピングと、この Worker 用のサービスアカウント（プロバイダーは、ほかの Worker が使っていなければ）

<a id="vars"></a>

## 設定と運用の補足

### 変えられる設定（`vars`）

変えたら、デプロイし直すと反映されます。ダッシュボードで変えた値は、次のデプロイで `wrangler.jsonc` の値に戻ることがあるので、`wrangler.jsonc` のほうを直してください。

| 名前 | 既定 | 内容 |
|---|---|---|
| `LIVE_MODEL` | `gpt-live-1.2` | 会話のモデル（変えるときだけ `vars` に足す） |
| `BACKEND_MODEL` | `gpt-6.3-astra` | 調べもののモデル |
| `DIARY_MODEL` | 空 | 作業日記のモデル。空なら `BACKEND_MODEL` と同じ |
| `STORE_PREFIX` | `live-tab-share/` | R2 のキーの先頭 |
| `DAILY_MAX_MINUTES` | `60` | 1 日の上限（分）。`0` で上限なし。D1 が必要 |
| `DAILY_MAX_SESSIONS` | `20` | 1 日の上限（回）。`0` で上限なし。D1 が必要 |
| `DAILY_MAX_AI` | `30` | AI 検索・手順書・作業日記・日報・週報の 1 日の合計上限（分割日記は各部で 1 回）。`0` で上限なし。D1 が必要 |
| `LIMIT_SCOPE` | `user` | 利用者ごと。`global` は全員で共有 |
| `REQUIRE_D1` | `false` | `true` にすると D1 未設定時も新規会話・再接続・履歴 AI・日記を停止 |
| `ADMIN_USER_IDS` | 空欄 | 管理者の識別子（[管理者の登録](#admin)） |
| `TIMEZONE` | `Asia/Tokyo` | 「1 日」の区切り |
| `ACCESS_TEAM_DOMAIN`・`ACCESS_AUD` | なし | 手順 4 の値（必須） |

利用時間、会話回数、履歴 AI と作業日記の合計回数を集計します。利用者別の場合、利用者数に応じて全体の利用可能量が増えます。全員共通でも利用記録の更新と再接続は本人だけに限定されます。同じ日の直近 10 分以内に記録がある接続からの再接続は、元の接続 1 件につき 1 回だけ回数に含めず、時間は加算します。通常終了後や日付変更後は新規扱いです。

**D1 が未設定で `REQUIRE_D1` が `false` の場合、どの上限も働きません。** D1 を設定した後は、集計・予約に失敗した場合に新しい有料リクエストを 503 で停止します。すでに接続した会話はそのまま続きます。障害中は利用時間が記録されない場合があります。

会話と AI の回数は、D1 の条件付き INSERT で上限確認と予約を同時に行います。接続失敗時には予約の解除を試みます。ただし、Worker が日記・履歴 AI の応答待ちで時間切れになった場合は、処理済みの可能性があるため 1 回分を残します。すでに開始した複数の会話の残り時間を相互に予約する仕組みはありません。

`DAILY_MAX_MINUTES` の判定には、ブラウザーから届く利用時間を使います。料金の確実な歯止めには、OpenAI 側の利用上限も設定してください。

<a id="admin"></a>

### 管理者を登録する

1. 管理者本人が Access でログインした状態で `/api/config` を開き、`userId` の値を確認します。値が null の場合は Access の利用者 ID が取得できていません。
2. 本人と照合した 64 桁の識別子を `worker/wrangler.jsonc` の `vars.ADMIN_USER_IDS` に設定し、再デプロイします。複数の場合はカンマ区切りです。JWT やメールアドレスは入力しません。
3. 管理者の `/api/config` で `admin` が true になること、一般利用者で `/admin`、`/admin.html`、`/api/admin/summary` が 403 になることを確認します。空欄では誰にも管理権限がありません。

管理画面は集計の取得と本文の読み取りを合わせて 15 秒待ちます。通信が復旧したら「再試行」を押してください。ログインが切れた場合は「ログインを確認」で別タブを開き、再認証してから同じ期間で再試行できます。

<a id="migration"></a>

### 既存の D1 を使う場合と記録の内容

更新前に D1 のバックアップを確認してください。初回の利用記録アクセス時に Worker が既存の `sessions` に不足する列（`owner`、`parent_rid`、`next_day`、`day_seconds`、`usage_modes`）と索引を追加します。既存テーブルに新規作成用の `schema.sql` を手動で流す必要はありません。所有者不明の旧記録は全体集計と全員共通枠には含め、個人枠には含めません。切り替え当日も旧記録を上限に反映したい場合は `LIMIT_SCOPE` を `global` にしてください。更新前の接続は終了してから切り替えてください。

`usage_modes`（TEXT）には、開始日と翌日の音声・映像・待機の秒数を計 6 個の数値として JSON で保存します。この列がなかった頃の記録は NULL のまま残します。

「通話料金・月間予算」で対象期間の切り替え、CSV の秒数、予算の通知を確認できます。`GET /api/costs` は本人の直近 12 暦月、`period=current` は今月、`scope=global` は管理者だけが取得できる全員合計です。予算は各ブラウザーの設定で、他の利用者への通知やサーバーでの利用制限は行いません。

日付をまたぐ接続に備えて、Worker が接続枠を予約した時刻と `TIMEZONE` を基準に、4 時間以内に日付が変わる場合の翌日と日付境界までの秒数を記録します。接続確立までの待ち時間などで実際の配分とずれる場合があります。1 接続の記録上限は 4 時間です。管理画面の接続一覧には接続の合計秒数を、日別合計には分割後の秒数を使います。境界の秒数がない古い記録は再計算しません。

同じ利用者で過去 90 秒以内に更新された別の未終了接続を検出すると警告します。再接続元は除外します。異常終了直後などは警告が出る場合があります。控えの再送では最終接続時刻を更新せず、同じ接続の累計秒数は最大値を採用します。通信障害時は 5 秒から最長 2 分まで間隔を延ばして再試行します。認証切れの場合は同じ利用者で再ログインしてください。

## 既存環境を更新する場合

Worker と `public/` の静的ファイルは、必ず同じ版を一緒にデプロイします。

1. 更新前に会話を終了し、送信の完了を確認します。未保存の記録はダウンロードしておきます。
2. [更新の手順](#update) でデプロイします。
3. 開いたままの会話画面と履歴画面を再読み込みします。古い画面からの R2 への保存や削除は拒否されることがあります。
4. 端末に一時保存の控えがある場合は、「表示中の控えを診断」で確認します。診断による送信や削除はありません。チェックサムのない古い控えは「確認不可」と表示されますが、復元はできます。

画面が起動しない場合は、ブラウザーの開発者ツールで `/main.mjs` などの各 `.mjs` が JavaScript として届いているか確認してください。

### 保存と削除のしくみ

- **保存先の照合**：R2 への書き込みと履歴の操作では、画面が `X-Store-Prefix` を送ります。Worker は Access の利用者から計算した保存先と比べ、一致しなければ 409 を返します。録画の完了要求には、開始時に発行した `recordingId` と送信サイズも必要です。
- **同時編集の検出**：履歴の案件名と手順書は、読み込んだ版の ETag を `X-File-Version` に指定して保存します。新規作成は `new` です。別の操作で更新されていれば 409 を返します。
- **履歴の下書き**：自動保存は初期状態でオフです。オンにするとブラウザーの IndexedDB（`tab-coach-history-drafts`）に保存します。R2 の完全削除や Access のログアウト後も端末に残るので、共有端末では使わず、不要な控えは「端末の下書きの管理」で削除してください。
- **ごみ箱**：会話フォルダの `.history` は、移動・復元・完全削除の状態を表す内部ファイルです。バックアップや移行では会話フォルダと一緒に扱ってください。ごみ箱への移動は状態だけを更新し、ごみ箱に有効期限はありません。バケット側のライフサイクルによる削除や、外部からの変更は防げません。
- **完全削除**：複数のファイルにまたがるため、失敗すると一部だけ残る場合があります。中断に備え、会話ごとの Durable Object が約 1 分後の [アラーム](https://developers.cloudflare.com/durable-objects/api/alarms/) を予約し、残ったファイルをごみ箱に戻します。残ったファイルは、確認してからもう一度削除してください。

### 会話単位の排他制御

`worker/wrangler.jsonc` では入口を `src/entry.ts` とし、`FOLDERS` に `FolderCoordinator` を割り当てています。初回の通常デプロイで [SQLite ベースのクラスを作成する移行](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/)（`v1-folder-coordinator`）を適用します。既存の R2 ファイルの変換や D1 のスキーマ変更は不要です。R2 を使わない構成でも既定の設定はクラスを作成します。

1. 既存環境では旧版の保存・再送・削除の完了を待ちます。同じバケットと接頭辞を別の Worker や旧版から並行して書き換えないでください。排他制御は同じ Durable Objects 名前空間を通る操作に適用されます。
2. `worker` で `npm ci`、`npm run typecheck`、`npm test`、`npm run test:folders`、`npx wrangler deploy --dry-run` を実行します。`env.FOLDERS (FolderCoordinator)` と、R2 を利用する場合の `env.STORE` を確認します。ドライランでは移行されません。
3. 手順 8 のデプロイ後、試験用の会話を2タブで開き、片方で更新した後の古い版の保存・削除が拒否されること、ごみ箱から復元できることを確認します。完全削除の確認には破棄できる試験記録だけを使います。
4. 以後も移行タグとクラスの対応を維持します。完全削除後は R2 の本文と `.history` を消し、Durable Object に削除済みの印だけを保持します。同じ会話キーは再利用できません。旧版への切り戻しや名前空間の差し替えでは再送防止が効かなくなるため、書き込みを止めた上で同じ名前空間を使う修正版を優先してください。

`FOLDERS` がない場合、本文保存、録画開始・パート送信・確定、移動・復元・完全削除は HTTP 503 になります。各パートの送信前に Durable Object で削除状態を確認します。これに伴いパートごとに状態確認のリクエストと R2 のメタデータ読み取りが増えます。動画本体は Worker から R2 に送ります。未完了アップロードの中止は削除後も可能です。

### 作業履歴を有効にする

R2 の読み書きには Access の署名検証済み JWT の `sub` が必要です。既定のキーは `live-tab-share/users/<利用者別の識別子>/<日時-UUID>/<ファイル名>` です。識別子はチームドメインと `sub` から決まります。D1 は履歴機能には不要です。利用者ごとに R2 のプレフィックスを分けるため、同じアプリを使う人の間で履歴は共有されません。共有PCではPC上の保存先とブラウザーのプロファイルも利用者ごとに分けてください。

旧形式のR2記録を使う場合は、所有者を確認した記録だけを会話フォルダごとPCへ取得し、履歴画面で親フォルダを開けます。R2に移す場合は、本人でログインした `/api/config` の `storePrefix` の下に、元の会話フォルダを保ってコピーします。移行元の削除や自動移行は行いません。チームドメインや利用者IDが変わったときも同様に確認してください。

`/history` と `/api/history` も Access の対象に含めます。本人で短い録画を作り、R2一覧、動画の途中再生、字幕の移動、案件変更、別ユーザーの一覧に出ないことを確認してください。AI検索・手順書生成・日報・週報は `BACKEND_MODEL` を使用します。

### 履歴の取得回数を確認する

アプリから保存する標準形式の `project.json` は案件名（最大 64 文字）を同じ R2 オブジェクトのカスタムメタデータ `projectV1` にも記録します。URL エンコードした値は復元できるため、メタデータも案件名と同様に扱ってください。文字起こし、日記、手順書の本文はこのメタデータには含めません。外部ツールで案件ファイルを差し替える際は古い `projectV1` を引き継がないでください。

1. 試験用の履歴で案件名を保存し、新しいタブで作業履歴を開きます。ブラウザーのネットワーク欄で `/api/history` に `projects=1` が付くこと、該当する `project.json` の個別 GET が不要になったことを確認します。
2. 旧形式の記録も開いて案件名が表示されることを確認します。旧形式は個別 GET が発生します。確認のために過去の記録を書き換える必要はありません。
3. 別タブで同じ案件名を変更した場合に元のタブで上書きが拒否されること、録画の途中再生ができることを確認します。

<a id="checks"></a>

## 設置後に詳しくテストする場合

### 通話前の機器確認

マイクテストで選んだ入力に反応すること、停止後に確認用の入力が解放されることを確認します。カメラの確認画面では「共有開始」が出ないことを確認します。

画面のみ、小窓、左右分割で「取得映像」「送信実測」「合成目標」と録画容量の目安を比較します。機密情報のない画面でタブ切り替え・スリープ復帰・USB 機器の抜き差しを試し、共有対象が勝手に切り替わらないことを確認します。長時間の録画は先頭・中間・末尾を再生して音ずれを確認してください。端末の発熱、CPU 使用率、実際のディスク残量は OS 側で確認してください。

### 会話の確認

`/api/check` が確かめるのは、モデル一覧までです。短い会話で、次も確かめます。

1. 「はじめる」でタブを共有し、声のやり取りができる。
2. 画面について聞くと、見えている内容に合った答えが返る。
3. 「おわる」のあと、録画と文字起こしが保存先にある。
4. 通話中に目印を付け、「作業日記をつくる」で目印を含む日記ができる。履歴から日報を作成し、参照日時を確認する。「この作業の続きを相談する」で引き継ぎのチェックが初期状態でオフになっていることを確認する。
5. D1 と管理者を設定した場合、管理者でログインし、`/admin.html` に記録が出る。

### マイク・カメラ・画面共有の確認

- 通話前にマイクの一覧を取得して USB マイクを選び、通話中に内蔵マイクへ変更します。ミュート状態、入力レベル、録画音声を確認します。
- テスト用タブに「画面にカメラを追加」からカメラを重ねます。共有前の取り消し、小窓の移動・大小変更、合成後の録画再生、背面タブでの更新、再接続、「カメラだけ停止」を確認します。
- 録画中に左右分割と入れ替えを試し、小窓に戻してドラッグと矢印キーで移動します。録画を再生し、変更が同じファイルに反映されていることを確認します。ページ再読み込み後にカメラを追加し直し、前回の配置が復元されること、確認中に変更をキャンセルしても保存済みの配置が残ることを確認します。
- 画面全体にカメラを追加して録画の確認が出ること、自動再開をオフにした状態で通信が切れると両入力が停止することを確認します。

内蔵カメラと USB カメラのある PC で、機密情報の映らない状態で次を確認してください。

- タブ共有から「カメラを選ぶ」を開き、2 台を順にプレビューしてキャンセルします。元のタブの録画にカメラ映像が入っていないことを確認します。
- 「共有開始」で確認した映像に切り替えます。「カメラを変更」で USB カメラに切り替え、録画が分かれ、左右反転が手元の表示にだけ適用されることを確認します。
- USB カメラを外し、内蔵カメラに自動で切り替わらず音声だけになることを確認します。再接続後は「一覧を更新」で選び直します。

「画質と映像の送信」で自動調整をオンにしてタブを共有し、プレビュー下で「取得映像」と「送信上限」を確認します。通話中にオフにすると固定に戻り、録画を継続できることを確認します。CPU 制限やエンコード遅延が続いたときは「送信上限」に調整理由が表示されます。「通信・保存の診断」で通信状態と処理負荷を個別に確認できます。統計を取得できない環境では自動調整を行いません。

画面共有の動作確認には、機密情報のないテスト用の画面を使います。ブラウザーの選択画面でウィンドウを選び、ブラウザー以外のアプリを共有して上部に「ウィンドウ共有中」と出ることを確認します。「共有する画面を選び直す」からディスプレイ全体を選び、確認を取り消すと元の共有が続くこと、再度選んで同意すると「画面全体共有中」に変わることを確認します。上部に通知の映り込みに関する警告が出ることも確認してください。

- 自動録画をオンにして画面全体を選び、共有を許可した後に録画だけをキャンセルします。共有が続き、録画中の表示が出ないことを確認します。
- テスト環境で接続を切り、画面全体の共有が終了し、音声だけで再接続することを確認します。次に画面全体を選び直し、プレビュー下の自動再開をオンにして再接続を試します。
- 「映像・録画を停止」を押し、映像と録画が停止して音声での会話が続くこと、次の共有でもタブ・ウィンドウ・画面全体を選べることを確認します。

### Access 再認証と保存の確認

実際の通話には利用料がかかるため、試験環境で短い会話と機密情報を含まない映像を使います。

1. 自動再接続と R2 保存を有効にし、通話と録画を開始します。Access の認証が失効した状態で通話の切断と再接続を試します。
2. 「再ログイン待ち」と表示され、マイクと共有映像の取得が停止することを確認します。元のタブは開いたまま、別タブで元の利用者としてログインします。
3. 元のタブに戻るだけではマイクが起動しないこと、「本人確認後に音声で再開」で音声だけが戻ることを確認します。終了後は録画・字幕・文字起こしの保存先と、D1 使用時は利用記録も確認します。
4. 別の試験用利用者に切り替えた場合は再開できないこと、待機中の「おわる」や 3 分の期限後は再ログインしても通話が戻らないことを確認します。

### 録画・保存・履歴の確認

テスト用の保存先と、機密情報を含まないタブで確認します。

- 音声だけで開始し、録画予約を解除して画面を共有します。録画が開始されないことを確認し、自動録画のスイッチをオンにします。
- マイクをミュートし、入力レベルがゼロになること、自分の声が相手と録画に届かないことを確認します。小窓から解除し、マイクのつなぎ直しも確認します。
- 録画を一時停止してから再開します。終了後に結果画面、2 本の動画、対応する字幕、休止時間を除く録画時間を確認します。
- 「メモリ節約」をオンにして、時間または約 96 MiB で分割した各動画と字幕の番号を確認します。「時間で分割しない」では、保存先があれば約 200 MiB ごとに分かれることを確認します。字幕送信だけが遅いときは、動画保存の確定後に「録画の保持量」が減ることを確認します。
- R2 のみを有効にした試験環境で、録画のパート送信を失敗させます。保存エラーとダウンロードが表示され、未取得の間は離脱確認が出ることを確認します。取得した動画を再生して長さと音声を確認します。
- 履歴で手順書と案件名を追加します。別のタブで同じ手順書を更新し、先に開いたタブからの保存が拒否されることを確認します。
- 不要な試験用記録に限り、ごみ箱へ移動して再読み込みし、通常の一覧から消えることと復元できることを確認します。完全削除の確認をキャンセルした場合は記録が残ることも確認します。
- D1 の試験環境で回数上限の残りを 1 回にし、別タブから同時に開始します。一方だけが成功し、もう一方が 429 になることを確認します。履歴 AI についても同様です。実際に接続した分には利用料がかかります。

### 日記・削除保護・バックアップの確認

- テスト用の会話で日記の端末保存を有効にし、停止後に履歴から再開します。完了分が再送されないこと、別のログインでは控えが表示されないことを確認します。
- R2 一覧を年月で限定し、削除保護の設定と解除を試します。ごみ箱に移した後、保護期間中は完全削除できず復元できることを確認します。アプリの削除保護はバケット側のライフサイクル設定や管理者の直接操作には適用されません。
- 短い試験録画をバックアップし、空の別フォルダへ復元して再生します。照合・補完の確認には機密情報のないファイルを使います。

## この手順書で確かめた範囲

- 確かめたこと：型チェック、`npm test`、`wrangler deploy --dry-run`（wrangler 4.176.0）、初回の設定例とテスト用の ID を入れた設定例の読み込み。
- 公式ドキュメントをもとに書いたこと：Cloudflare と OpenAI の画面操作、実際のデプロイ、`cf` でログインしたあとの出力。画面の名前や出力の項目は、変わっていることがあります。
- 未確認：Worker に直接付けた Access で、この Worker の JWT の検証が通るか（通らないときの代わりの方法は「ページや API が開けない」にあります）。

## 参考（公式）

- [OpenAI バインディング](https://developers.cloudflare.com/workers/configuration/federated-credentials/openai/)
- [Worker ID の調べ方と OIDC](https://developers.cloudflare.com/workers/configuration/federated-credentials/oidc-identity/)
- [`cf` CLI](https://developers.cloudflare.com/cf/get-started/)
- [`cf` と Wrangler の違い](https://developers.cloudflare.com/cf/wrangler/)
- [Workers の Cloudflare Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)
- [Access の JWT の検証と AUD](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
- [アカウント ID の調べ方](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/)
- [Wrangler の設定項目](https://developers.cloudflare.com/workers/wrangler/configuration/)
- [OpenAI の Workload Identity Federation](https://developers.openai.com/api/docs/guides/workload-identity-federation/)
