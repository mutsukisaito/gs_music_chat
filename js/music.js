/**
 * @typedef {Object} RhythmNote
 * @property {string} pitch 音階。たとえば C4 は「ド」
 * @property {number} startTime 録音開始から押すまでの時間（ミリ秒）
 * @property {number} duration 押していた時間（ミリ秒）
 */

/**
 * @typedef {Object} RhythmPost
 * @property {number|string} id 投稿を識別する値。ローカルでは数値、Firestore では文字列
 * @property {string} nickname 投稿時の表示名
 * @property {RhythmNote[]} notes 録音順に並んだ音の配列
 * @property {string} [date] ローカル投稿の日時。画面に表示する文字列
 * @property {number} [createdAt] 共有投稿の日時。Firestore の日時をミリ秒に変換した値
 * @property {string} [ownerUid] 共有投稿を保存したユーザーの ID
 * @property {boolean} [shared] Firestore から受け取った投稿なら true
 */

const synth = new Tone.Synth().toDestination();
// $ で始まる変数には、画面の要素を操作するための jQuery オブジェクトを入れる
const $chatList = $("#chat-list");
const $scaleKeys = $(".scale-key");
const rhythmItemTemplate = document.querySelector("#rhythm-item-template");
const rhythmsStorageKey = "savedRhythms";
const selectedPitchStorageKey = "selectedPitch";
const recordingLimitMs = 2 * 60 * 1000;
const googleAuthErrorMessages = {
    "auth/configuration-not-found": "Firebase Console の Authentication を開始し、Google ログインを有効にしてください。",
    "auth/operation-not-allowed": "Firebase Console の Authentication で Google ログインを有効にしてください。",
    "auth/unauthorized-domain": "Firebase Console の Authentication → 設定 → 承認済みドメインに、このページのホスト名を追加してください。",
    "auth/popup-blocked": "ブラウザーでこのページのポップアップを許可し、もう一度ログインしてください。"
};

// 待機・録音準備・録音・再生・音階選択は同時に行わないので、状態を1つの変数で管理する
let mode = "idle";
let recordStartTime = 0;
let recordingTimer = null;
// 録音中だけ使う配列。ボタンを離すたびに音の情報を1件追加する
let recordedNotes = [];
let activePad = null;

let selectedPitch = "C4";
let scalePreviewRequest = 0;
let scaleSynth;
let lastScalePreviewTime = -Infinity;

// 共有先の確認中は、誤ってローカルに保存しないよう録音を待つ
let cloudState = location.protocol === "file:" ? "local" : "checking";
// cloud は firebase-cloud.js が返す、認証や投稿を操作するためのオブジェクト
let cloud = null;
let cloudUser = null;
let recordingUser = null;
let cloudAuthBusy = false;
// Firestore から受け取った最新の共有投稿。ローカル保存分は別に読み込む
let sharedRhythms = [];
let sharedRhythmsLoaded = false;
let stopWatchingRhythms;
let playbackSynth = null;
let activePlayback = null;
let pendingPost = null;

/**
 * 画面の状態を切り替え、表示するボタンと押せるボタンを更新する。
 * @param {string} nextMode 次の状態。たとえば "recording" は録音中
 */
function setMode(nextMode) {
    mode = nextMode;
    const isRecording = mode === "recording";
    const isScaleOpen = mode === "selectingPitch";

    // 録音準備中や再生中は、待機画面のまま操作を休止する
    $(".idle-controls").prop("hidden", isRecording || isScaleOpen);
    $(".record-controls").prop("hidden", !isRecording);
    $("#scalePicker").prop("hidden", !isScaleOpen);
    $("#scaleBtn").attr("aria-expanded", String(isScaleOpen));
    $("#practiceBtn, #scaleBtn").prop("disabled", mode !== "idle");
    $("#playBtn, #endBtn").prop("disabled", !isRecording);
    syncRecordingAndAuthButtons();
    syncPlaybackButtons();
}

// 録音を始められるかは、画面の状態に加えて保存先とログイン状態で決まる
function syncRecordingAndAuthButtons() {
    const controlsBusy = mode !== "idle" || cloudAuthBusy;
    const canRecord = cloudState === "local" || (cloudState === "ready" && Boolean(cloudUser));
    $("#googleSignIn, #googleSignOut").prop("disabled", controlsBusy);
    $("#startRecBtn").prop("disabled", controlsBusy || !canRecord);
}

// 一覧が更新されたときも呼び、追加されたボタンに現在の状態を反映する
function syncPlaybackButtons() {
    $chatList.find(".playSavedBtn").each(function () {
        const isPlaying = activePlayback !== null && activePlayback.id === this.dataset.id;
        $(this).prop("disabled", mode !== "idle" && !isPlaying)
            .toggleClass("is-playing", isPlaying)
            .attr("aria-label", isPlaying ? "再生を停止" : "リズムを再生");
    });
}

/**
 * localStorage に入っている JSON 文字列を、投稿の配列に戻す。
 * @returns {RhythmPost[]} 保存した投稿。初回など、データがなければ空の配列
 */
function loadRhythms() {
    return JSON.parse(localStorage.getItem(rhythmsStorageKey)) || [];
}

/**
 * 投稿の配列を JSON 文字列として保存し、保存した内容で一覧を更新する。
 * @param {RhythmPost[]} rhythms 追加や削除が反映されたローカル投稿の配列
 */
function saveRhythms(rhythms) {
    localStorage.setItem(rhythmsStorageKey, JSON.stringify(rhythms));
    renderRhythmList(rhythms);
}

/**
 * ローカルと Firestore の投稿をまとめ、1件ずつ一覧に表示する。
 * @param {RhythmPost[]} [localRhythms] ローカル投稿。省略すると localStorage から読み込む
 */
function renderRhythmList(localRhythms = loadRhythms()) {
    // ... で2つの配列の要素を並べ、新しい配列を作る
    const rhythms = [...localRhythms, ...sharedRhythms];
    if (activePlayback && !rhythms.some(item => String(item.id) === activePlayback.id)) {
        finishPlayback(activePlayback, true);
    }
    $("#emptyRhythms").prop("hidden", !sharedRhythmsLoaded || rhythms.length > 0);
    $chatList.empty();
    // forEach は投稿ごとに中の関数を呼ぶ。item は今回表示する1件分のデータ
    rhythms.forEach(function (item) {
        const $li = $(rhythmItemTemplate.content.firstElementChild.cloneNode(true));

        // 保存した名前は HTML として解釈せず、文字として表示する
        const nickname = item.nickname || "誰かさん";
        $li.find(".avatarName").attr("title", nickname).text((item.nickname || "N").slice(0, 1));
        $li.find(".postName").text(nickname);
        $li.find(".timeStamp").text(item.shared ? formatPostDate(new Date(item.createdAt)) : item.date || "YYYY/MM/DD");
        $li.attr("data-rhythm-id", item.id);
        $li.find("button").attr("data-id", item.id);
        if (item.shared && item.ownerUid !== cloudUser?.uid) {
            $li.find(".deleteRhythmBtn").remove();
        }
        $li.find(".rhythm-line").html(formatRhythmLine(item.notes));
        $chatList.append($li);
    });
    syncPlaybackButtons();
    revealPostedRhythm();
}

// 投稿した行を表示できたら対象の ID を消し、同じ投稿に何度もスクロールしない
function revealPostedRhythm() {
    if (!pendingPost?.id) { return; }

    // Firestore の保存完了と一覧の更新は別々に届くので、投稿が描画されるまで待つ
    // filter で投稿IDが一致した行を残し、先頭の1行を [0] で取得する
    const row = $chatList.children().filter(function () {
        return this.dataset.rhythmId === pendingPost.id;
    })[0];
    if (!row) { return; }

    pendingPost = null;
    const footer = document.querySelector(".chat-composer");
    const distance = row.getBoundingClientRect().bottom - footer.getBoundingClientRect().top;
    window.scrollBy(0, distance + 12);
}

/**
 * @param {Date} date 表示したい日時を表す Date オブジェクト
 * @returns {string} 画面用の日付文字列。例 2026/12/01 09:05
 */
function formatPostDate(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    const hour = String(date.getHours()).padStart(2, "0");
    const minute = String(date.getMinutes()).padStart(2, "0");
    return `${year}/${month}/${day} ${hour}:${minute}`;
}

/**
 * @param {Object} user Firebase Authentication から受け取ったログイン情報
 * @returns {string} Google の表示名。空欄なら「Google ユーザー」
 */
function googleDisplayName(user) {
    return user.displayName?.trim() || "Google ユーザー";
}

/**
 * @param {string} message 画面に出す案内。空文字を渡すと案内欄を隠す
 */
function showCloudStatus(message) {
    $("#cloudStatus").text(message).prop("hidden", !message);
}

/**
 * 利用者には対処の案内を出し、開発者向けのエラーコードはコンソールに記録する。
 * @param {string} message 画面に表示する案内
 * @param {Error} error Firebase などから受け取ったエラー
 */
function reportCloudError(message, error) {
    showCloudStatus(message);
    console.error(message, error.code || error.message);
}

/**
 * Firebase から認証状態を受け取るたびに、ログイン表示と共有一覧を更新する。
 * @param {?Object} user ログイン中は Firebase のユーザー情報、ログアウト中は null
 */
function updateCloudUser(user) {
    stopWatchingRhythms?.();
    stopWatchingRhythms = null;
    cloudUser = user;
    cloudState = "ready";
    pendingPost = null;
    sharedRhythms = [];
    sharedRhythmsLoaded = false;
    $(".account-name").text(user ? googleDisplayName(user) : "").prop("hidden", !user);
    $("#googleSignIn").prop("hidden", Boolean(user));
    $("#googleSignOut").prop("hidden", !user);
    renderRhythmList();
    syncRecordingAndAuthButtons();
    showCloudStatus(user ? "" : "Googleでログインするとリズムを共有できます。");
    if (!user) { return; }

    // ログアウトやアカウント切り替えの後は、以前の一覧を表示しない
    // watchRhythms に成功時と失敗時の関数を渡す。戻り値は一覧の監視を止める関数
    stopWatchingRhythms = cloud.watchRhythms(function (items) {
        // items は Firestore の一覧を画面用に変換した投稿の配列
        // 待っている間にユーザーが変わった場合、以前のユーザー向けの結果は使わない
        if (cloudUser !== user) { return; }
        sharedRhythms = items;
        sharedRhythmsLoaded = true;
        renderRhythmList();
    }, function (error) {
        if (cloudUser !== user) { return; }
        sharedRhythmsLoaded = false;
        $("#emptyRhythms").prop("hidden", true);
        const message = error.code === "permission-denied"
            ? "共有リズムの読み込みが拒否されました。Firestore のルールを確認してください。"
            : "共有リズムの読み込みに失敗しました。";
        reportCloudError(message, error);
    });
}

/**
 * 設定を読み込み、Firebase を使う場合はログイン状態の監視を始める。
 * @returns {Promise<void>} 初期化処理の完了。実際のログイン状態は updateCloudUser に届く
 */
async function initializeCloud() {
    try {
        const config = await loadFirebaseConfig();
        if (config) {
            // await で接続の準備を待つ。認証や Firestore の処理は firebase-cloud.js に任せる
            cloud = await createFirebaseCloud(config);
            // updateCloudUser はここで実行せず、Firebase がログイン状態を知らせるときに呼ぶ
            cloud.watchUser(updateCloudUser, function (error) {
                updateCloudUser(null);
                reportCloudError("Googleログインを確認できませんでした。", error);
            });
            return;
        }
        // 設定がない場合は、録音の保存先をこのブラウザー内にする
        cloudState = "local";
    } catch (error) {
        cloudState = "failed";
        reportCloudError("Firebase に接続できませんでした。設定を確認してください。", error);
    }
    syncRecordingAndAuthButtons();
}

// 同じ関数が2つのボタンのクリックを受ける。this は実際に押されたボタン
$("#googleSignIn, #googleSignOut").on("click", async function () {
    if (!cloud || this.disabled) { return; }

    cloudAuthBusy = true;
    syncRecordingAndAuthButtons();
    try {
        if (this.id === "googleSignIn") {
            await cloud.signIn();
        } else {
            await cloud.signOut();
        }
    } catch (error) {
        if (error.code !== "auth/popup-closed-by-user") {
            const guidance = googleAuthErrorMessages[error.code];
            const suffix = error.code ? `（${error.code}）` : "";
            const message = guidance || "Googleアカウントの操作に失敗しました。";
            reportCloudError(message + suffix, error);
        }
    } finally {
        cloudAuthBusy = false;
        syncRecordingAndAuthButtons();
    }
});

/**
 * @param {RhythmNote[]} notes 1件の投稿に入っている音の配列
 * @returns {string} 各音を線として表示するための HTML 文字列
 */
function formatRhythmLine(notes) {
    if (!notes || notes.length === 0) { return ""; }

    // map で各音を HTML に変換し、join で配列の要素を1つの文字列につなげる
    return notes.map(function (note, index) {
        // 1音を途切れない線で描き、次の音までの間隔は余白で表す
        const length = Math.min(Math.max(Math.round(note.duration / 120), 1), 8);
        const nextNote = notes[index + 1];
        const gap = nextNote
            ? Math.min(Math.max(Math.round((nextNote.startTime - note.startTime - note.duration) / 150), 1), 6)
            : 0;

        return `<span class="rhythm-note" style="--note-length: ${length}; --note-gap: ${gap}"></span>`;
    }).join("");
}

// 音階を選ぶ
$("#scaleBtn").on("click", function () {
    if (mode !== "idle") { return; }

    finishPadPress(false);
    setMode("selectingPitch");
    $scaleKeys.filter('[aria-pressed="true"]')[0].focus();
});

// 鍵盤を閉じ、キーボード操作の位置を開く前のボタンに戻す
function closeScalePicker() {
    if (mode !== "selectingPitch") { return; }

    // 音声の準備を待っている途中で閉じた場合、その試聴は取り消す
    scalePreviewRequest++;
    setMode("idle");
    $("#scaleBtn")[0].focus();
}

$("#closeScaleBtn").on("click", closeScalePicker);
$("#scalePicker").on("keydown", function (event) {
    if (event.key === "Escape") { closeScalePicker(); }
});

/**
 * 選んだ音階を、練習・録音で使う値と画面の両方に反映する。
 * @param {HTMLButtonElement} key 押された鍵盤。data-pitch に音階が入っている
 */
function selectPitchKey(key) {
    selectedPitch = key.dataset.pitch;
    $scaleKeys.attr("aria-pressed", "false");
    $(key).attr("aria-pressed", "true");
    $("#selectedNote").text(key.textContent.trim());
}

// 鍵盤を押したら試聴し、最後に鳴った音階をブラウザーに保存する
$scaleKeys.on("click", async function () {
    if (mode !== "selectingPitch") { return; }

    const request = ++scalePreviewRequest;
    try {
        await Tone.start();
        // 待っている間に別の鍵盤が押されたら、古い試聴は鳴らさない
        if (request !== scalePreviewRequest) { return; }

        const pitch = this.dataset.pitch;
        scaleSynth ??= new Tone.Synth().toDestination();
        // 連打で同じオーディオ時刻になっても、次の音は前の音より後に鳴らす
        const previewTime = Math.max(scaleSynth.now(), lastScalePreviewTime + scaleSynth.blockTime);
        scaleSynth.triggerAttackRelease(pitch, 0.25, previewTime);
        lastScalePreviewTime = previewTime;
    } catch (error) {
        console.error("音階を試聴できませんでした", error);
        return;
    }

    selectPitchKey(this);
    try {
        localStorage.setItem(selectedPitchStorageKey, selectedPitch);
    } catch (error) {
        console.error("音階を保存できませんでした", error);
    }
});

// 録音開始時のユーザーを覚えておき、録音の途中でログイン状態が変わったか後で確認する
$("#startRecBtn").on("click", async function () {
    if (this.disabled || mode !== "idle") { return; }
    finishPadPress(false);
    recordingUser = cloudUser;
    setMode("startingRecording");

    try {
        await Tone.start();
    } catch (error) {
        console.error("録音を開始できませんでした", error);
        setMode("idle");
        $("#startRecBtn")[0].focus();
        return;
    }

    recordedNotes = [];
    recordStartTime = performance.now();
    setMode("recording");
    recordingTimer = setTimeout(finishRecording, recordingLimitMs);
    $("#playBtn")[0].focus();
});

/**
 * 練習と録音で共通の処理。押した時刻と音階を記録し、音を鳴らす。
 * @param {HTMLButtonElement} button 実際に押されたボタン
 * @param {number|string} input ポインターの ID、または押したキーの文字列
 * @param {boolean} [isTouch=false] 画面を指で押した操作かどうか
 * @returns {Promise<void>} 音を鳴らす処理の完了。保存用の音データはボタンを離したときに作る
 */
async function startPadPress(button, input, isTouch = false) {
    const startedAt = performance.now();
    if (mode === "recording" && startedAt - recordStartTime >= recordingLimitMs) {
        finishRecording();
        return;
    }

    const press = {
        button,
        input,
        isTouch,
        pitch: selectedPitch,
        startedAt,
        sounding: false
    };
    activePad = press;
    button.classList.add("is-pressed");

    try {
        if (mode !== "recording") {
            await Tone.start();
        }
        // 音声の準備中にボタンを離した場合、後から音が鳴らないようにする
        if (activePad !== press) { return; }

        synth.triggerAttack(press.pitch);
        press.sounding = true;
    } catch (error) {
        if (activePad === press) {
            finishPadPress(false);
        }
        console.error("リズムの音を鳴らせませんでした", error);
    }
}

/**
 * 押している音を止め、録音中なら必要に応じて音の配列に追加する。
 * @param {boolean} saveNote 録音にこの音を含めるときは true、操作の中断なら false
 */
function finishPadPress(saveNote) {
    const press = activePad;
    if (!press) { return; }

    activePad = null;
    press.button.classList.remove("is-pressed");
    if (press.sounding) {
        synth.triggerRelease();
    }

    if (saveNote && mode === "recording" && press.sounding && press.button.id === "playBtn") {
        // 2分に達したとき押したままの音は、録音の上限までを保存する
        const startTime = press.startedAt - recordStartTime;
        const endTime = Math.min(performance.now() - recordStartTime, recordingLimitMs);
        if (endTime > startTime) {
            recordedNotes.push({ pitch: press.pitch, startTime, duration: endTime - startTime });
        }
    }
}

// event には操作の種類や入力元が入る。押した指やキーと一致する操作だけで音を止める
$(".rhythm-pad")
    .on("pointerdown", function (event) {
        if (this.disabled || activePad || event.button !== 0) { return; }

        const { pointerId, pointerType } = event.originalEvent;
        // ボタンの外で指を離しても、その操作をこのボタンで受け取る
        this.setPointerCapture(pointerId);
        startPadPress(this, pointerId, pointerType === "touch");
    })
    .on("pointerup pointercancel lostpointercapture", function (event) {
        if (activePad?.button === this && activePad.input === event.originalEvent.pointerId) {
            finishPadPress(event.type === "pointerup");
        }
    })
    .on("touchend touchcancel", function (event) {
        if (!activePad?.isTouch || activePad.button !== this) { return; }

        // 長押しの終了を pointerup で受け取れない場合も、指が離れたら解除する
        const stillTouched = Array.from(event.originalEvent.touches)
            .some(touch => this.contains(touch.target));
        if (!stillTouched) {
            finishPadPress(event.type === "touchend");
        }
    })
    .on("contextmenu", function (event) {
        event.preventDefault();
    })
    .on("keydown keyup", function (event) {
        if (event.key !== " " && event.key !== "Enter") { return; }

        event.preventDefault();
        if (event.type === "keydown" && !this.disabled && !activePad && !event.originalEvent.repeat) {
            startPadPress(this, event.key);
        } else if (event.type === "keyup" && activePad?.button === this && activePad.input === event.key) {
            finishPadPress(true);
        }
    })
    .on("blur", function () {
        if (activePad?.button === this && typeof activePad.input === "string") {
            finishPadPress(false);
        }
    });

$(window).on("blur", function () {
    finishPadPress(false);
});

/**
 * 「終了」と2分のタイマーで、同じ保存処理を使う。録音した音がない場合は保存しない。
 * @returns {Promise<void>} ローカル保存または共有投稿の処理が終わると完了する
 */
async function finishRecording() {
    if (mode !== "recording") { return; }

    clearTimeout(recordingTimer);
    recordingTimer = null;
    // まだ押している音も録音に含め、保存の前に状態を戻して二重保存を防ぐ
    finishPadPress(true);
    // 今回の配列は notes に取っておき、次の録音には新しい空の配列を使う
    const notes = recordedNotes;
    const userAtStart = recordingUser;
    recordedNotes = [];
    recordingUser = null;

    setMode("idle");
    $("#startRecBtn")[0].focus();
    if (notes.length === 0) { return; }

    if (cloudState !== "local") {
        await shareRecording(notes, userAtStart);
        return;
    }

    const now = new Date();
    const id = now.getTime();
    const saved = loadRhythms();
    pendingPost = { id: String(id) };
    // push で新しい投稿を配列の末尾に追加し、一覧全体を保存する
    saved.push({
        id,
        nickname: "N",
        date: formatPostDate(now),
        notes
    });
    saveRhythms(saved);
}

/**
 * 録音した音を Firestore に共有する。
 * @param {RhythmNote[]} notes 今回録音した音の配列
 * @param {?Object} userAtStart 録音を始めたときのログイン情報
 * @returns {Promise<void>} 投稿が完了するか、エラーの案内を表示すると完了する
 */
async function shareRecording(notes, userAtStart) {
    const user = cloudUser;
    if (!user || user.uid !== userAtStart?.uid) {
        showCloudStatus("ログイン状態が変わったため、もう一度録音してください。");
        return;
    }
    if (notes.length > sharedRhythmNoteLimit) {
        showCloudStatus(`共有できるリズムは${sharedRhythmNoteLimit}音までです。`);
        return;
    }

    // 先に始めた投稿の応答が遅れても、最新の投稿の表示を変えない
    const post = { id: null };
    pendingPost = post;
    try {
        // ログイン情報、投稿に表示する名前、録音した音の配列を firebase-cloud.js に渡す
        // 保存の戻り値 saved から、新しい Firestore ドキュメントの ID を取得できる
        const saved = await cloud.postRhythm(user, googleDisplayName(user).slice(0, 120), notes);
        if (pendingPost !== post) { return; }

        showCloudStatus("");
        post.id = saved.id;
        revealPostedRhythm();
    } catch (error) {
        if (pendingPost !== post) { return; }

        pendingPost = null;
        reportCloudError("リズムを共有できませんでした。", error);
    }
}

$("#endBtn").on("click", finishRecording);

/**
 * 再生のタイマーを解除し、画面を待機状態に戻す。
 * @param {Object} playback 終了する再生の情報。投稿 ID とタイマーを持つ
 * @param {boolean} [stopSound=false] 途中停止なら true。最後まで再生した場合は省略する
 */
function finishPlayback(playback, stopSound = false) {
    if (activePlayback !== playback) { return; }

    clearTimeout(playback.timer);
    activePlayback = null;
    if (stopSound && playbackSynth) {
        // 再生専用のシンセを破棄すると、鳴っている音と予約済みの音をまとめて止められる
        playbackSynth.dispose();
        playbackSynth = null;
    }
    setMode("idle");
}

// 一覧を描き直しても、新しいボタンで再生・削除できるように一覧側でクリックを受ける
$chatList.on("click", ".playSavedBtn", async function () {
    const id = this.dataset.id;
    if (activePlayback && activePlayback.id === id) {
        finishPlayback(activePlayback, true);
        return;
    }
    if (mode !== "idle") { return; }

    // find でボタンの ID に一致する投稿を1件探す。一致しなければ undefined になる
    const target = [...loadRhythms(), ...sharedRhythms].find(function (item) {
        return String(item.id) === id;
    });

    if (!target || !target.notes || target.notes.length === 0) { return; }

    finishPadPress(false);
    const playback = { id, timer: null };
    activePlayback = playback;
    setMode("playing");

    try {
        await Tone.start();
        if (activePlayback !== playback) { return; }
        playbackSynth ??= new Tone.Synth().toDestination();

        // 録音開始から最初の音までの無音を除き、音の間隔を保つ
        const firstStartTime = target.notes[0].startTime;
        const playbackStart = playbackSynth.now();
        let playbackEnd = playbackStart;

        // Tone.js には秒を渡し、音声の時計で各音を予約する
        target.notes.forEach(function (note) {
            const noteStart = playbackStart + (note.startTime - firstStartTime) / 1000;
            const duration = note.duration / 1000;
            playbackSynth.triggerAttackRelease(note.pitch, duration, noteStart);
            playbackEnd = Math.max(playbackEnd, noteStart + duration);
        });

        playback.timer = setTimeout(function () {
            finishPlayback(playback);
        }, (playbackEnd - playbackSynth.immediate()) * 1000);
    } catch (error) {
        if (activePlayback !== playback) { return; }
        console.error("リズムを再生できませんでした", error);
        finishPlayback(playback, true);
    }
});

// 共有投稿は Firebase に削除を依頼し、ローカル投稿は保存済みの配列から除く
$chatList.on("click", ".deleteRhythmBtn", async function () {
    const id = this.dataset.id;
    const shared = sharedRhythms.find(item => item.id === id);
    if (shared) {
        // 画面でも投稿者を確認する。Firebase 側では別途セキュリティルールで権限を確認する
        if (shared.ownerUid !== cloudUser?.uid) { return; }
        try {
            // Firebase には削除対象の ID を渡し、完了後の一覧は監視処理から受け取る
            await cloud.deleteRhythm(id);
        } catch (error) {
            reportCloudError("共有したリズムを削除できませんでした。", error);
        }
        return;
    }
    // filter は条件が true の投稿だけを残した、新しい配列を返す
    const updated = loadRhythms().filter(function (item) {
        return String(item.id) !== id;
    });
    saveRhythms(updated);
});

const savedPitch = localStorage.getItem(selectedPitchStorageKey);
// 鍵盤にある音階だけを復元し、未設定の場合は最初の「ド」を使う
const savedPitchKey = $scaleKeys.filter(function () {
    return this.dataset.pitch === savedPitch;
})[0];
if (savedPitchKey) {
    selectPitchKey(savedPitchKey);
}

// ローカル投稿を先に表示し、Firebase の接続確認はその後に始める
renderRhythmList();
setMode("idle");
initializeCloud();
