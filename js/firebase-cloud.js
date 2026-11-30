// 音数の上限は firestore.rules の投稿ルールとそろえる
const sharedRhythmNoteLimit = 100;
// 2分制限を設ける前に共有した録音も再生できるようにする
const sharedPlaybackLimitMs = 5 * 60 * 1000;

// 設定ファイルのないローカル版では、Firebase SDK を読み込まない
async function loadFirebaseConfig() {
    if (location.protocol === "file:") { return null; }

    const response = await fetch("./firebase-config.json", { cache: "no-store" });
    if (response.status === 404) { return null; }
    if (!response.ok) { throw new Error("Firebase の設定ファイルを読み込めませんでした"); }
    const config = await response.json();
    const requiredKeys = ["apiKey", "authDomain", "projectId", "appId"];
    if (!requiredKeys.every(key => typeof config?.[key] === "string" && config[key].trim())) {
        throw new Error("Firebase の Web 設定が不足しています");
    }
    return config;
}

function validSharedNotes(notes) {
    if (!Array.isArray(notes) || notes.length === 0 || notes.length > sharedRhythmNoteLimit) { return false; }

    // Firestore のルールで配列全体の型と件数を確認し、再生前に1音ずつ検証する
    return notes.every(function (note, index) {
        return note && typeof note.pitch === "string" && /^[CDEFGAB]4$/.test(note.pitch)
            && Number.isFinite(note.startTime) && note.startTime >= 0
            && Number.isFinite(note.duration) && note.duration > 0
            && note.startTime + note.duration <= sharedPlaybackLimitMs
            && (index === 0 || note.startTime > notes[index - 1].startTime);
    });
}

async function createFirebaseCloud(config) {
    const sdk = "https://www.gstatic.com/firebasejs/13.4.0";
    const [appSdk, authSdk, dbSdk] = await Promise.all([
        import(`${sdk}/firebase-app.js`),
        import(`${sdk}/firebase-auth.js`),
        import(`${sdk}/firebase-firestore.js`)
    ]);
    const app = appSdk.initializeApp(config);
    const auth = authSdk.getAuth(app);
    const database = dbSdk.getFirestore(app);
    const rhythms = dbSdk.collection(database, "rhythms");
    const latestRhythms = dbSdk.query(rhythms, dbSdk.orderBy("createdAt", "desc"), dbSdk.limit(100));

    return {
        watchUser(callback, onError) {
            return authSdk.onAuthStateChanged(auth, callback, onError);
        },
        signIn() {
            return authSdk.signInWithPopup(auth, new authSdk.GoogleAuthProvider());
        },
        signOut() {
            return authSdk.signOut(auth);
        },
        watchRhythms(callback, onError) {
            let receivedList = false;
            return dbSdk.onSnapshot(latestRhythms, { includeMetadataChanges: true }, function (snapshot) {
                // サーバーから一覧を取得する前は、空のキャッシュを「投稿なし」と扱わない
                if (snapshot.empty && snapshot.metadata.fromCache) { return; }
                // 接続状態だけが変わったときは、再生ボタンを描き直さない
                if (receivedList && snapshot.docChanges().length === 0) { return; }
                receivedList = true;

                const items = [];
                snapshot.forEach(function (post) {
                    const { ownerUid, nickname, createdAt, notes } = post.data({ serverTimestamps: "estimate" });
                    if (typeof ownerUid !== "string" || typeof nickname !== "string"
                        || !(createdAt instanceof dbSdk.Timestamp) || !validSharedNotes(notes)) { return; }
                    items.push({
                        id: post.id,
                        ownerUid,
                        nickname,
                        createdAt: createdAt.toMillis(),
                        notes,
                        shared: true
                    });
                });
                callback(items.reverse());
            }, onError);
        },
        postRhythm(user, nickname, notes) {
            if (!validSharedNotes(notes)) {
                return Promise.reject(new Error("共有リズムの音の形式が正しくありません"));
            }
            return dbSdk.addDoc(rhythms, {
                ownerUid: user.uid,
                nickname,
                createdAt: dbSdk.serverTimestamp(),
                notes
            });
        },
        deleteRhythm(id) {
            return dbSdk.deleteDoc(dbSdk.doc(rhythms, id));
        }
    };
}
