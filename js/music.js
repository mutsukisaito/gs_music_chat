const synth = new Tone.Synth().toDestination();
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
let recordedNotes = [];
let activePad = null;

let selectedPitch = "C4";
let scalePreviewRequest = 0;
let scaleSynth;
let lastScalePreviewTime = -Infinity;

// 共有先の確認中は、誤ってローカルに保存しないよう録音を待つ
let cloudState = location.protocol === "file:" ? "local" : "checking";
let cloud = null;
let cloudUser = null;
let recordingUser = null;
let cloudAuthBusy = false;
let sharedRhythms = [];
let sharedRhythmsLoaded = false;
let stopWatchingRhythms;
let playbackSynth = null;
let activePlayback = null;
let pendingPost = null;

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

function syncRecordingAndAuthButtons() {
    const controlsBusy = mode !== "idle" || cloudAuthBusy;
    const canRecord = cloudState === "local" || (cloudState === "ready" && Boolean(cloudUser));
    $("#googleSignIn, #googleSignOut").prop("disabled", controlsBusy);
    $("#startRecBtn").prop("disabled", controlsBusy || !canRecord);
}

function syncPlaybackButtons() {
    $chatList.find(".playSavedBtn").each(function () {
        const isPlaying = activePlayback !== null && activePlayback.id === this.dataset.id;
        $(this).prop("disabled", mode !== "idle" && !isPlaying)
            .toggleClass("is-playing", isPlaying)
            .attr("aria-label", isPlaying ? "再生を停止" : "リズムを再生");
    });
}

// 録音したリズムは配列として読み込み、保存した内容をそのまま一覧に表示する
function loadRhythms() {
    return JSON.parse(localStorage.getItem(rhythmsStorageKey)) || [];
}

function saveRhythms(rhythms) {
    localStorage.setItem(rhythmsStorageKey, JSON.stringify(rhythms));
    renderRhythmList(rhythms);
}

function renderRhythmList(localRhythms = loadRhythms()) {
    const rhythms = [...localRhythms, ...sharedRhythms];
    if (activePlayback && !rhythms.some(item => String(item.id) === activePlayback.id)) {
        finishPlayback(activePlayback, true);
    }
    $("#emptyRhythms").prop("hidden", !sharedRhythmsLoaded || rhythms.length > 0);
    $chatList.empty();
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

function revealPostedRhythm() {
    if (!pendingPost?.id) { return; }

    // Firestore の保存完了と一覧の更新は別々に届くので、投稿が描画されるまで待つ
    const row = $chatList.children().filter(function () {
        return this.dataset.rhythmId === pendingPost.id;
    })[0];
    if (!row) { return; }

    pendingPost = null;
    const footer = document.querySelector(".chat-composer");
    const distance = row.getBoundingClientRect().bottom - footer.getBoundingClientRect().top;
    window.scrollBy(0, distance + 12);
}

function formatPostDate(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    const hour = String(date.getHours()).padStart(2, "0");
    const minute = String(date.getMinutes()).padStart(2, "0");
    return `${year}/${month}/${day} ${hour}:${minute}`;
}

function googleDisplayName(user) {
    return user.displayName?.trim() || "Google ユーザー";
}

function showCloudStatus(message) {
    $("#cloudStatus").text(message).prop("hidden", !message);
}

function reportCloudError(message, error) {
    showCloudStatus(message);
    console.error(message, error.code || error.message);
}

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
    stopWatchingRhythms = cloud.watchRhythms(function (items) {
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

async function initializeCloud() {
    try {
        const config = await loadFirebaseConfig();
        if (config) {
            cloud = await createFirebaseCloud(config);
            cloud.watchUser(updateCloudUser, function (error) {
                updateCloudUser(null);
                reportCloudError("Googleログインを確認できませんでした。", error);
            });
            return;
        }
        cloudState = "local";
    } catch (error) {
        cloudState = "failed";
        reportCloudError("Firebase に接続できませんでした。設定を確認してください。", error);
    }
    syncRecordingAndAuthButtons();
}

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

// リズムを線で表す
function formatRhythmLine(notes) {
    if (!notes || notes.length === 0) { return ""; }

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

function selectPitchKey(key) {
    selectedPitch = key.dataset.pitch;
    $scaleKeys.attr("aria-pressed", "false");
    $(key).attr("aria-pressed", "true");
    $("#selectedNote").text(key.textContent.trim());
}

$scaleKeys.on("click", async function () {
    if (mode !== "selectingPitch") { return; }

    const request = ++scalePreviewRequest;
    try {
        await Tone.start();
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

// 録音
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

// 練習と録音で同じ音を鳴らす
async function startPadPress(button, input) {
    const startedAt = performance.now();
    if (mode === "recording" && startedAt - recordStartTime >= recordingLimitMs) {
        finishRecording();
        return;
    }

    const press = {
        button,
        input,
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

$(".rhythm-pad")
    .on("pointerdown", function (event) {
        if (this.disabled || activePad || event.button !== 0) { return; }

        const { pointerId } = event.originalEvent;
        this.setPointerCapture(pointerId);
        startPadPress(this, pointerId);
    })
    .on("pointerup pointercancel lostpointercapture", function (event) {
        if (activePad?.button === this && activePad.input === event.originalEvent.pointerId) {
            finishPadPress(event.type === "pointerup");
        }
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

// 「終了」と2分のタイマーで、同じ保存処理を使う
async function finishRecording() {
    if (mode !== "recording") { return; }

    clearTimeout(recordingTimer);
    recordingTimer = null;
    // まだ押している音も録音に含め、保存の前に状態を戻して二重保存を防ぐ
    finishPadPress(true);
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
    saved.push({
        id,
        nickname: "N",
        date: formatPostDate(now),
        notes
    });
    saveRhythms(saved);
}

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

// 削除ボタン
$chatList.on("click", ".deleteRhythmBtn", async function () {
    const id = this.dataset.id;
    const shared = sharedRhythms.find(item => item.id === id);
    if (shared) {
        if (shared.ownerUid !== cloudUser?.uid) { return; }
        try {
            await cloud.deleteRhythm(id);
        } catch (error) {
            reportCloudError("共有したリズムを削除できませんでした。", error);
        }
        return;
    }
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

renderRhythmList();
setMode("idle");
initializeCloud();
