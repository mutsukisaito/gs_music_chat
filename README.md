# リズムチャット

自分で刻んだリズムを録音し、再生・共有できるWebアプリです。鍵盤で音階を選べます。録音は最長2分で、投稿済みのリズムは再生中のボタンをもう一度押すと止まります。

## 公開版

[リズムチャットを開く](https://dev20-chat-pj.web.app/)

## ローカルで試す

クローンしたフォルダで次を実行し、[http://localhost:8765/](http://localhost:8765/) を開きます。

```sh
python3 -m http.server 8765 --bind 127.0.0.1
```

Firebaseの設定ファイルがなければ、録音はブラウザーの `localStorage` に保存されます。Googleログインとリズム共有を試す場合は、[Firebase 接続手順](FIREBASE_SETUP.md) を参照してください。
