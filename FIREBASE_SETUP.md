# Firebase 接続手順

## Firebase コンソールで準備する

1. [Firebase コンソール](https://console.firebase.google.com/)で新しいプロジェクトを作成します。
2. **Firestore Database → データベースを作成** を開きます。Standard エディション、データベース ID `(default)`、ロケーション **Tokyo（`asia-northeast1`）**、**本番環境モード**を選びます。作成後にリージョンは変更できません。
3. **Authentication** を開き、初回は **始める** を押します。**Sign-in method** で **Google** を有効にして保存します。ローカルで確認する場合は **Authentication → Settings → Authorized domains** に `localhost` を追加します。
4. **プロジェクトの設定 → マイアプリ** で Web アプリを登録し、Web 用の Firebase 設定を表示します。
5. **Firestore Database → ルール** に `firestore.rules` の内容を貼り付けて公開します。コマンドで公開する場合は、`firebase deploy --only firestore:rules --project PROJECT_ID` で対象のプロジェクトを指定します。

コレクションやドキュメントは、最初の共有投稿時にアプリが作成します。コレクション名は `rhythms` です。投稿には `ownerUid` と `nickname`（文字列）、`createdAt`（Firestore の Timestamp）、`notes`（音の配列）が入ります。

## ローカルに設定を置く

作業フォルダで以下を実行し、作成した `firebase-config.json` を開きます。

```sh
cp firebase-config.example.json firebase-config.json
```

テンプレートの各項目を Web アプリの設定値に置き換えます。JSON の各項目名と値は二重引用符で囲みます。

`firebase-config.json` は `.gitignore` の対象です。Web 設定はブラウザーから参照されます。データへのアクセスは Firebase Authentication と Cloud Firestore のルールで制御します。この構成で管理者用のサービスアカウント鍵を発行する必要はありません。

## ローカルで確認する

```sh
python3 -m http.server 8765 --bind 127.0.0.1
```

[http://localhost:8765/](http://localhost:8765/) を開き、「Googleでログイン」を使います。

- 右上と新しい共有投稿には Google アカウントの表示名が出ます。すでに保存した投稿には、投稿時の名前が表示されます。
- Google ログイン済みの利用者は共有リズムの最新100件を再生できます。共有投稿を削除できるのは投稿者本人です。
- 既存の `localStorage` の録音は同じブラウザー・同じURLから引き続き再生できます。共有先への自動アップロードは行いません。`file://` で保存した録音とローカルサーバー上で保存した録音は、ブラウザーの保存領域が異なります。

設定ファイルを置いていないローカル版は、従来どおり `localStorage` で動作します。
