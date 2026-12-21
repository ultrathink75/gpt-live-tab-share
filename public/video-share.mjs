import { prepareOverlay } from "./video-overlay.mjs";
import { createCameraPicker } from "./camera-picker.mjs";
import { QUALITY, createVideoQuality } from "./video-quality.mjs";
import { createMotionMonitor } from "./video-motion.mjs";

export function createVideoShare(browser, {
  $, ui, S, val, session, recording, approvedSurfaces, updateGuide, log,
  addNote, tellModel, showWarn, countCost, markActive, onVideoSample
}) {
  const { window, navigator, MediaStream } = browser;
  const { endSegment, startRecording, setRecUi } = recording;
  const cameras = createCameraPicker(browser, $);
  const motion = createMotionMonitor(browser, { preview: ui.preview, log, markActive });
  let video, videoTrack, peer;
  let pendingTrack = null, pendingKind = null;   // つながる前に用意した映像（session.started で差し込む）
  let carryTrack = null, carryKind = null;       // つなぎ直しのあいだ預かる画面共有（もう一度選び直さなくてよいように）
  let videoSource = null;          // "screen" | "camera" | null（手元で映しているもの）
  let sending = false;             // 映像を OpenAI に送っているか
  let autoPaused = false;          // 画面が変わらないので自動で止めているか
  // 画面の送り方。画面は動きが少ないので、OpenAI に送るコマ数（fps）を下げて解像度を優先する。
  // 録画は手元のトラックから録るので、取り込みは毎秒 15 コマまでにしておき、送るときだけ送り口でコマ数を絞る
  const videoQuality = createVideoQuality(message => {
    $("sendQuality").hidden = !message;
    $("sendQuality").textContent = message;
  }, (now, metrics, first) => {
    if (sending && !attaching && browser.Date.now() - now <= 9000)
      onVideoSample(now, metrics, overlays.get(videoTrack)?.metrics(), first);
  });
  const CAPTURE_FPS = 15;

  S.adaptiveQuality.addEventListener("change", () => { if (videoSource === "screen" || videoSource === "combined") configureSender(); });
  S.quality.addEventListener("change", () => { if (videoSource === "screen") void applyQuality(); });
  // ===== 映像（画面共有とカメラ）=====
  const surfaces = {browser:"ブラウザータブ", window:"ウィンドウ", monitor:"画面全体"};
  class ShareChoiceError extends Error {}
  const resumeMonitor = $("resumeMonitor");
  let videoGeneration = 0, choosing = false, attaching = null;
  const overlays = new WeakMap();
  const screenOf = track => overlays.get(track)?.screen ?? track;
  const cameraOf = track => overlays.get(track)?.camera ?? track;
  function inUse(input) {
    return [videoTrack,pendingTrack,carryTrack,attaching].some(t => t &&
      (t === input || screenOf(t) === input || cameraOf(t) === input));
  }
  // stop() で終了する場合は ended が発火しないため、自分で監視を外す。
  const endHandlers = new WeakMap();
  function watchEnd(track, why) {
    const handler = () => {
      if (inUse(track)) void stopVideo({ why });
    };
    endHandlers.set(track, handler);
    track.addEventListener("ended", handler, { once: true });
  }
  function unwatchEnd(track) {
    const handler = endHandlers.get(track);
    if (handler) track.removeEventListener("ended", handler);
    endHandlers.delete(track);
  }
  // 画面単独と合成の切り替えでは許可済みの画面トラックを引き継ぐ。
  function release(track, keep) {
    if (!track || track === keep || track === overlays.get(keep)?.screen) return;
    const mix = overlays.get(track);
    unwatchEnd(track);
    if (!mix) { track.stop(); return; }
    mix.dispose();
    release(mix.camera);
    if (mix.screen !== screenOf(keep)) release(mix.screen);
  }
  function cancelVideoRequest() {
    cameras.cancel();
    videoGeneration++;
    choosing = false;
    release(attaching, videoTrack);
    attaching = null;
  }
  function discardWaitingVideo() {
    release(pendingTrack);
    release(carryTrack);
    pendingTrack = pendingKind = carryTrack = carryKind = null;
  }
  function updateCaptureInfo() {
    const {width, height, frameRate} = videoTrack?.getSettings?.() ?? {};
    const info = [width && height && width + " × " + height, frameRate && Math.round(frameRate * 10) / 10 + " fps"].filter(Boolean);
    const output = $("captureInfo");
    const sent = $("sentVideo");
    const mix = overlays.get(videoTrack);
    const stats = sending && videoQuality.snapshot(browser.Date.now());
    const parts = [];
    if (stats?.width) parts.push(stats.width+" × "+stats.height);
    if (stats?.fps != null) parts.push(stats.fps+" fps");
    if (stats?.sentKbps != null) parts.push(stats.sentKbps+" kbps");
    if (stats?.cpuLimited) parts.push("CPU 負荷で画質制限中");
    else if (stats?.bandwidthLimited) parts.push("帯域制限中");
    const actual = [parts.length ? "送信実測　"+parts.join(" ・ ") : "",
      mix && "合成目標 "+mix.fps+" fps"].filter(Boolean).join(" ／ ");
    if (sent.textContent!==actual) {
      sent.textContent=actual;
      sent.hidden=!actual;
    }
    const value = info.length ? "取得映像　" + info.join(" ・ ") : "";
    if (output.textContent !== value) {
      output.hidden = !value;
      output.textContent = value;
    }
  }
  function setVideoButtons() {
    const active = videoTrack || pendingTrack || carryTrack || attaching;
    const monitor = approvedSurfaces.get(active) === "monitor";
    $("monitorWarning").hidden = !monitor;
    $("resumeOption").hidden = !monitor || !videoTrack;
    if (!monitor) resumeMonitor.checked = false;
    updateCaptureInfo();
    const can = session.ready && !session.userEnding && !choosing && !attaching && video?.currentDirection === "sendonly";
    ui.screen.disabled = !can || !navigator.mediaDevices?.getDisplayMedia;
    ui.screen.textContent = videoSource === "combined" ? "画面のみに切り替え" : videoSource === "screen" ? "共有する画面を選び直す" : "画面を共有";
    ui.camera.disabled = !can || !navigator.mediaDevices?.getUserMedia || !navigator.mediaDevices.enumerateDevices;
    const combined = videoSource === "combined";
    $("addCamera").hidden = videoSource !== "screen";
    $("addCamera").disabled = ui.camera.disabled;
    $("removeCamera").hidden = $("overlayLive").hidden = !combined;
    $("removeCamera").disabled = !can;
    ui.camera.textContent = combined ? "カメラのみに切り替え" : videoSource === "camera" ? "カメラを変更" : "カメラを選ぶ";
    ui.preview.classList.toggle("camera-mirror", !!cameras.settings(videoTrack || pendingTrack)?.mirror);
    ui.stopVideo.disabled = !active && !choosing;
    $("emergencyStop").hidden = ui.stopVideo.disabled;
    ui.next.disabled = !session.ready;
    ui.miniVideo.textContent = !ui.stopVideo.disabled ? "映像を止める" : "画面を共有";
    updateGuide();
    ui.previewOff.classList.toggle("hidden", !!videoTrack || !!pendingTrack);
    ui.liveBadge.classList.toggle("hidden", !videoTrack);
    const source = videoSource === "camera" ? "カメラ" :
      (surfaces[approvedSurfaces.get(videoTrack)] || "画面") + (combined ? "＋カメラ" : "");
    const disconnected = session.reconnecting ? (active ? "再接続中（映像保持中）" : "再接続中") : "未接続";
    $("liveSource").textContent = !session.ready ? disconnected : autoPaused ? source + "送信休止" : !sending ? "音声のみ" : source + "共有中";
    ui.miniVideo.disabled = ui.stopVideo.disabled && ui.screen.disabled;
    ui.miniNext.disabled = !session.ready;
    ui.miniQuiet.disabled = !session.ready;
    setRecUi();
    ui.liveBadge.classList.toggle("paused", autoPaused);
    ui.liveBadge.textContent = sending ? source + "を送信中" : autoPaused ? "送信を休止中（変化なし）" : "";
  }
  function releaseLocalVideo({ keep = false } = {}) {
    videoQuality.stop();
    endSegment();
    if (!keep) release(videoTrack);
    videoTrack = undefined;
    videoSource = null;
    countCost();
    sending = false;
    autoPaused = false;
    motion.reset();
    ui.preview.srcObject = null;
  }
  async function getScreenTrack(generation) {
    const q = QUALITY[val("quality")] ?? QUALITY.sharp;
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: "browser", width: { ideal: q.w, max: q.w }, height: { ideal: q.h, max: q.h }, frameRate: { ideal: CAPTURE_FPS, max: CAPTURE_FPS } },
      audio: false,
      selfBrowserSurface: "exclude",   // このページ自身は選べないように（合わせ鏡を防ぐ）
      surfaceSwitching: "exclude", // 共有先の変更はアプリの「選び直す」から再確認する
      monitorTypeSurfaces: "include",
      systemAudio: "exclude",
    });
    const [track] = stream.getVideoTracks();
    for (const t of stream.getTracks()) if (t !== track) t.stop();
    try {
      if (generation !== videoGeneration) { release(track); return null; }
      // 共有範囲を確認し、全画面は同意を得るまでプレビュー・送信・録画へ渡さない。
      const surface = track?.getSettings?.().displaySurface;
      if (!Object.hasOwn(surfaces,surface))
        throw new ShareChoiceError("共有範囲を確認できません。パソコンの Chrome または Edge でお試しください。");
      if (surface === "monitor") {
        if (!window.confirm("選んだディスプレイ全体を OpenAI に送信しますか？\n通知やほかのアプリも映り、録画中は保存されます。機密情報が表示されていないことを確認してください。"))
          throw new ShareChoiceError("画面全体の共有をキャンセルしました。");
      }
      approvedSurfaces.set(track,surface);
      watchEnd(track, "画面の共有が止まりました。もう一度見せるときは「画面を共有」を押してください。");
    } catch (e) {
      release(track);
      throw e;
    }
    // 文字の多い画面だと伝え、エンコーダーに輪郭のくっきりさを優先させる
    if ("contentHint" in track) track.contentHint = "text";
    return track;
  }
  const cameraStopped = "カメラの接続が切れたため映像を停止しました。カメラを選び直してください。";
  async function checkCamera() {
    const track = cameraOf(videoTrack || pendingTrack || carryTrack);
    const settings = cameras.settings(track);
    if (!settings) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (inUse(track) &&
          !devices.some(d => d.kind === "videoinput" && d.deviceId === settings.id))
        void stopVideo({why:cameraStopped});
    } catch { /* 一覧を取得できない場合も ended を監視する */ }
  }
  navigator.mediaDevices?.addEventListener?.("devicechange",checkCamera);
  function configureSender() {
    if (!sending || !videoTrack || !video?.sender) return;
    void videoQuality.configure(video.sender, videoSource, val("quality"), val("adaptiveQuality"), {peer, track:videoTrack});
  }
  async function applyQuality() {
    if (!videoTrack || videoSource !== "screen") return;
    configureSender();
    const q = QUALITY[val("quality")] ?? QUALITY.sharp;
    try {
      await videoTrack.applyConstraints({ width: { ideal: q.w, max: q.w }, height: { ideal: q.h, max: q.h }, frameRate: { ideal: CAPTURE_FPS, max: CAPTURE_FPS } });
    } catch (e) { log("applyConstraints"); }
    updateCaptureInfo();
  }
  function matchesApproval(track) {
    const screen = screenOf(track);
    return approvedSurfaces.has(screen) && screen.readyState === "live" &&
      screen.getSettings?.().displaySurface === approvedSurfaces.get(screen) &&
      (!overlays.has(track) || cameras.matches(cameraOf(track)));
  }
  async function attachTrack(track, kind) {
    const current = video;
    if (!current || !session.ready || session.userEnding || track.readyState === "ended") { release(track, videoTrack); return; }
    if (kind === "camera" && !cameras.matches(track)) {
      release(track, videoTrack);
      throw new ShareChoiceError(cameraStopped);
    }
    if (kind !== "camera" && !matchesApproval(track)) {
      release(track, videoTrack);
      throw new ShareChoiceError("共有範囲が変わりました。画面を選び直してください。");
    }
    const generation = videoGeneration;
    const previous = videoTrack;
    attaching = track;
    setVideoButtons();
    try {
      overlays.get(track)?.resume();
      if (generation !== videoGeneration) return;
      await current.sender.replaceTrack(track);
    }
    catch (e) {
      if (generation !== videoGeneration) return; // cancelVideoRequest が解放または保持済み
      release(track, videoTrack);
      throw e;
    }
    finally { if (attaching === track) attaching = null; }
    if (generation !== videoGeneration || current !== video) return;
    if (!session.ready || session.userEnding) { release(track, videoTrack); return; }
    countCost();
    if (previous && previous !== track) { endSegment(); release(previous, track); if (screenOf(previous) !== screenOf(track)) resumeMonitor.checked = false; }
    videoTrack = track;
    videoSource = kind;
    sending = true;
    autoPaused = false;
    motion.reset();
    if (kind !== "screen") cameras.remember(cameraOf(track));
    overlays.get(track)?.commit();
    ui.preview.srcObject = new MediaStream([track]);
    setVideoButtons();
    configureSender();
    void startRecording();
    const surface = approvedSurfaces.get(track);
    const what = kind === "combined" ? surfaces[surface] + "＋カメラ" : kind === "screen" ? surfaces[surface] : "カメラ";
    ui.videoStatus.textContent = kind !== "camera"
      ? what + "を共有しています。" + (surface === "monitor" ? "通知やほかのアプリの映り込みにご注意ください。" : "操作しながら、声で聞いてください。")
      : cameras.settings(track).name + " の映像を送っています。";
    addNote(`— ${what}を見せはじめました —`);
    const source = {browser:"browser tab",window:"application window",monitor:"entire display"}[surface] || "camera";
    tellModel(`The caller started sharing their ${source}${kind === "combined" ? " and camera together" : ""}.`,
              kind === "combined" ? "画面とカメラを同時に共有中です。左右分割や小窓の配置は途中で変わるため、最新の映像で両者を区別してください。" :
              kind === "screen"
                ? "画面の共有が始まりました。これからは新しいフレームで、いま見えている画面をもとに案内してください。聞かれていないことを長く説明しないでください。"
                : "映像がカメラに切り替わりました。手元の紙や画面を映しています。いま見えているものをもとに話してください。");
    setVideoButtons();
  }
  async function shareVideo(kind) {
    const current = video;
    if (!current || !session.ready || session.userEnding || choosing || attaching) return;
    const generation = ++videoGeneration;
    choosing = true;
    // 確認前の映像や機器名が共有中のウィンドウ・画面全体に映り込むのを防ぐ。
    const hideScreen = kind !== "screen" && ["window","monitor"].includes(approvedSurfaces.get(videoTrack));
    const masked = hideScreen && videoTrack.enabled ? videoTrack : null;
    setVideoButtons();
    try {
      // 画面共有は、ボタンを押した直後に呼ばないとブラウザに断られるので、最初に呼ぶ
      const screen = videoTrack;
      const overlay = kind === "combined" && prepareOverlay(browser, $, ui.preview);
      if (kind === "combined" && (!overlay || videoSource !== "screen" || !matchesApproval(screen)))
        throw new ShareChoiceError("画面の取得を待って再試行してください。合成には対応ブラウザーが必要です。");
      if (masked) masked.enabled = false;
      let track = kind === "screen" ? await getScreenTrack(generation) : await cameras.choose(
        overlay ? "確認用の背景は直前の静止画です。共有開始後は画面とカメラをライブで送信します。" +
          (hideScreen ? " 選択中は共有画面と録画を黒くしています。" : "") :
        hideScreen ? "映り込みを防ぐため、選択中は共有画面と録画映像を黒くしています。キャンセルで元に戻ります。"
          : videoTrack ? "選択中も現在の映像の共有を続けます。共有開始で切り替わります。"
          : "共有するカメラをプレビューで確認できます。", videoTrack, overlay || null);
      if (!track) return;
      if (generation !== videoGeneration || current !== video) { release(track); return; }
      if (kind !== "screen") watchEnd(track, cameraStopped);
      if (overlay) {
        const camera = track;
        const valid = () => matchesApproval(screen) && cameras.matches(camera);
        try {
          if (!valid()) throw new ShareChoiceError("画面またはカメラを確認できません。");
          const mix = overlay.start(screen, camera, valid, output => {
            if (inUse(output)) void stopVideo({why:"合成映像を取得できなくなったため、映像を停止しました。"});
          });
          track = mix.track;
          overlays.set(track,mix);
          approvedSurfaces.set(track,approvedSurfaces.get(screen));
          watchEnd(track, "合成映像が停止しました。");
        } catch (error) { release(track, screen); throw error; }
      }
      await attachTrack(track, kind);
    } catch (e) {
      if (generation !== videoGeneration) return;
      log("video error");
      ui.videoStatus.textContent = e instanceof ShareChoiceError ? e.message + (videoTrack ? "元の共有を続けます。" : "") : kind === "screen"
        ? "画面を共有できませんでした（選ぶ画面を閉じたときもこうなります）。会話はそのまま続けられます。"
        : "カメラを使えませんでした。会話はそのまま続けられます。";
    } finally {
      if (masked?.readyState === "live") masked.enabled = true;
      if (generation === videoGeneration) { choosing = false; setVideoButtons(); }
    }
  }
  async function stopVideo({ silent = false, why = "" } = {}) {
    const current = video;
    cancelVideoRequest();
    discardWaitingVideo();
    releaseLocalVideo();
    setVideoButtons();
    const generation = videoGeneration;
    if (current && session.ready) {
      try { await current.sender.replaceTrack(null); } catch { /* トラックは停止済み */ }
    }
    if (generation !== videoGeneration || current !== video || silent) return;
    ui.videoStatus.textContent = why || "映像を止めました。";
    if (!session.ready) return;
    addNote("— 映像を止めました —");
    tellModel("The caller stopped sharing video. The last view may be out of date.",
              "画面の共有は止まっています。前に見た画面は履歴として扱い、いま何が見えるかと聞かれたら、いまは画面が見えていないと答えてください。");
    setVideoButtons();
  }
  ui.screen.onclick = () => shareVideo("screen");
  ui.camera.onclick = () => shareVideo("camera");
  $("addCamera").onclick = () => shareVideo("combined");
  $("removeCamera").onclick = async () => {
    const current = videoTrack;
    if (!overlays.has(current) || choosing || attaching) return;
    try { await attachTrack(screenOf(current),"screen"); }
    catch {
      if (current === videoTrack) await stopVideo({why:"画面だけに戻せないため映像を停止しました。"});
    }
  };
  ui.stopVideo.onclick = () => stopVideo();
  $("cameraStop").onclick = $("emergencyStop").onclick = () => {
    recording.cancelIntent();
    return stopVideo({why:"映像と録画を停止し、今回の録画予約を解除しました。音声での会話は続きます。"});
  };
  ui.miniVideo.onclick = () => (ui.stopVideo.disabled ? shareVideo("screen") : stopVideo());

  let checkingMotion = false;
  async function tickMotion() {
    const limit = Number(val("autoVideoOff")) * 1000;
    if (!session.ready || !videoTrack || attaching || checkingMotion || (!limit && !Number(val("idleEnd")))) return;
    const track = videoTrack;
    checkingMotion = true;
    try {
      const still = await motion.sample(track, videoSource);
      if (still === null || track !== videoTrack || attaching || !session.ready || session.userEnding) return;
      if (limit && sending && still > limit) await pauseVideo();
      else if (autoPaused && still < 1500) await resumeVideo("motion");
    } finally { checkingMotion = false; }
  }
  async function pauseVideo() {
    if (!sending || !video) return;
    const sender = video.sender, track = videoTrack;
    try { await sender.replaceTrack(null); }
    catch (e) {
      if (video?.sender !== sender || track !== videoTrack) return;
      motion.restartTimer();
      log("pause");
      showWarn("映像を休止できませんでした。送信は続いています。", 10000);
      return;
    }
    if (video?.sender !== sender || track !== videoTrack) return;
    countCost();
    sending = false;
    videoQuality.stop();
    autoPaused = true;
    ui.videoStatus.textContent = "画面が変わらないので、映像を送るのを休んでいます（画面が変わるか、話しかけると再開します）。";
    addNote("— 画面が変わらないので映像の送信を休止 —");
    tellModel("Video paused automatically because the screen stopped changing.",
              "画面がしばらく変わらないので、アプリが映像の送信を休んでいます。最後に見た画面が、いまもそのまま表示されています。");
    setVideoButtons();
  }
  async function resumeVideo(why) {
    if (!autoPaused || !videoTrack || !video || attaching || !session.ready || session.userEnding) return;
    if (videoSource === "camera" && !cameras.matches(videoTrack)) {
      await stopVideo({why:cameraStopped});
      return;
    }
    if (videoSource !== "camera" && !matchesApproval(videoTrack)) {
      await stopVideo({ why: "共有範囲が変わりました。画面を選び直してください。" });
      return;
    }
    const sender = video.sender, track = videoTrack;
    autoPaused = false;
    try { await sender.replaceTrack(track); }
    catch (e) {
      if (video?.sender !== sender || videoTrack !== track) return;
      autoPaused = true;
      log("resume error");
      showWarn("映像の送信を再開できませんでした。共有し直してください。");
      return;
    }
    if (video?.sender !== sender || videoTrack !== track) return;
    countCost();
    sending = true;
    configureSender();
    motion.restartTimer();
    ui.videoStatus.textContent = why === "speech" ? "話しかけたので、映像の送信を再開しました。" : "画面が変わったので、映像の送信を再開しました。";
    addNote("— 映像の送信を再開 —");
    tellModel("Video resumed.", "映像の送信が再開しました。新しいフレームで、いま見えている画面をもとに案内してください。");
    setVideoButtons();
  }

  function disconnect(keepVideo) {
    cancelVideoRequest();
    if (keepVideo && approvedSurfaces.get(videoTrack || pendingTrack || carryTrack) === "monitor" && !resumeMonitor.checked) {
      keepVideo = false;
      ui.videoStatus.textContent = "切断のため画面全体の共有を停止しました。再接続後に必要なら選び直してください。";
    }
    if (keepVideo && videoTrack && videoTrack.readyState === "live") { carryTrack = videoTrack; carryKind = videoSource; releaseLocalVideo({ keep: true }); }
    else {
      // つなぎ直しの途中でまた切れたときは、まだ差し込んでいない共有を預かり直す
      if (keepVideo && pendingTrack?.readyState === "live") { carryTrack = pendingTrack; carryKind = pendingKind; pendingTrack = null; }
      releaseLocalVideo();
    }
    if (keepVideo && pendingTrack) release(pendingTrack);
    if (!keepVideo) discardWaitingVideo();
    else overlays.get(carryTrack)?.suspend();
    pendingTrack = null; pendingKind = null;
    video = peer = undefined;
  }

  async function prepare(reconnect, isCurrent) {
    // 画面共有は、ボタンを押した直後（ほかの await より前）に呼ばないとブラウザに断られる
    if (reconnect && carryTrack?.readyState === "live") {
      pendingTrack = carryTrack; pendingKind = carryKind;
    } else if (reconnect && carryTrack) {
      release(carryTrack);
    } else if (!reconnect && val("shareFirst") && navigator.mediaDevices?.getDisplayMedia) {
      const generation = ++videoGeneration;
      choosing = true;
      setVideoButtons();
      try {
        const track = await getScreenTrack(generation);
        if (!isCurrent() || generation !== videoGeneration) release(track);
        else { pendingTrack = track; pendingKind = "screen"; }
      } catch (e) {
        if (!isCurrent()) return;
        if (generation === videoGeneration) {
          log("getDisplayMedia");
          ui.videoStatus.textContent = (e instanceof ShareChoiceError ? e.message : "画面を選択しませんでした。") + "声だけで始めます。あとで「画面を共有」を押せます。";
        }
      } finally {
        if (generation === videoGeneration) choosing = false;
      }
      if (!isCurrent()) return;
    }
    carryTrack = null; carryKind = null;
    setVideoButtons();
    if (pendingTrack) {
      ui.preview.srcObject = new MediaStream([pendingTrack]);
      ui.previewOff.classList.add("hidden");
    }
  }

  async function connected() {
    if (video?.currentDirection !== "sendonly") {
      ui.videoStatus.textContent = "映像の送信が使えませんでした（H.264 が使えない可能性）。声だけで続けられます。";
      release(pendingTrack);
      pendingTrack = pendingKind = null;
      ui.preview.srcObject = null;
    } else if (pendingTrack) {
      const t = pendingTrack, k = pendingKind;
      pendingTrack = null; pendingKind = null;
      if (t.readyState === "live") {
        try { await attachTrack(t, k); } catch (e) {
          log("attach error");
          release(t);
          ui.preview.srcObject = null;
          ui.videoStatus.textContent = e instanceof ShareChoiceError ? e.message : "映像を送信できませんでした。声だけで続けられます。";
        }
      } else { release(t); ui.preview.srcObject = null; }
    }
    setVideoButtons();
  }

  return {
    prepare, connected, disconnect, setVideoButtons,
    previewCamera() {
      if (session.ready || !ui.stop.disabled) return;
      return cameras.choose("この端末で映像を確認します。送信・録画は行いません。",null,null,true);
    },
    cancelPreview: cameras.cancel,
    checkAfterWake() {
      motion.reset();
      if (!videoTrack) return;
      if (videoTrack.readyState !== "live" ||
          !(videoSource==="camera" ? cameras.matches(videoTrack) : matchesApproval(videoTrack))) {
        void stopVideo({why:"復帰後に共有元を確認できません。共有する映像を選び直してください。"});
      } else void checkCamera();
    },
    pauseVideo, resumeVideo, stopVideo, tickMotion, resetMotion: motion.reset,
    setTransceiver(transceiver, connection) { video = transceiver; peer = connection; },
    get track() { return videoTrack; },
    get sending() { return sending; },
    get autoPaused() { return autoPaused; },
    qualitySnapshot: videoQuality.snapshot,
    get qualityWait() { return videoQuality.waiting; },
    compositionSnapshot: () => overlays.get(videoTrack)?.metrics() ?? null,
    sampleQuality(now) {
      updateCaptureInfo();
      if (sending && !attaching) void videoQuality.sample(now,true);
    }
  };
}
