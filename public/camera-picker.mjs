const storageKey = "tabCoachCamera.v1";
const widths = {480: 854, 720: 1280, 1080: 1920};

function cameraError(error) {
  switch (error.name) {
    case "NotAllowedError": return "カメラの使用が許可されていません。ブラウザーと OS の設定を確認してください。";
    case "NotReadableError": return "カメラを開けません。他のアプリで使用中の場合は閉じてください。";
    case "NotFoundError":
    case "OverconstrainedError": return "選んだカメラが見つかりません。一覧を更新してください。";
    default: return "カメラを確認できません。接続を確認して再試行してください。";
  }
}

export function createCameraPicker(browser, $) {
  const media = browser.navigator.mediaDevices;
  const dialog = $("cameraDialog"), device = $("cameraDevice"), quality = $("cameraQuality");
  const mirror = $("cameraMirror"), preview = $("cameraPreview"), status = $("cameraStatus");
  const check = $("cameraCheck"), send = $("cameraSend"), refresh = $("cameraRefresh");
  const approved = new WeakMap();
  let overlay, hideOverlay, testOnly = false;
  let resolveChoice, candidate, permissionStream, request = 0, listing = 0, needPermission = false;

  function clearPreview() {
    hideOverlay?.();
    hideOverlay = null;
    request++;
    send.disabled = true;
    check.disabled = false;
    permissionStream?.getTracks().forEach(t => t.stop());
    permissionStream = null;
    candidate?.stop();
    candidate = null;
    preview.srcObject = null;
    $("cameraPlaceholder").classList.remove("hidden");
  }

  function finish(track = null) {
    if (!resolveChoice) return;
    const resolve = resolveChoice;
    resolveChoice = null;
    listing++;
    if (track) candidate = null; // 確認済みのトラックだけを送信側に引き渡す
    clearPreview();
    $("overlayLive").append($("overlayControls"));
    overlay?.releaseSnapshot();
    overlay = null;
    dialog.close();
    resolve(track);
  }

  function valid(track, id) {
    return !!id && track?.readyState === "live" && track.getSettings().deviceId === id;
  }

  async function list(preferred, authorized = false) {
    const token = ++listing;
    refresh.disabled = check.disabled = true;
    try {
      const devices = await media.enumerateDevices();
      if (token !== listing) return;
      const cameras = devices.filter(d => d.kind === "videoinput" && d.deviceId);
      needPermission = !authorized && !cameras.some(d => d.label);
      check.textContent = needPermission ? "カメラを許可して一覧を取得" : "プレビュー";
      device.replaceChildren();
      function option(id, label) {
        const item = device.ownerDocument.createElement("option");
        item.value = id;
        item.textContent = label;
        device.append(item);
      }
      option("", needPermission ? "カメラの使用許可が必要です" : "カメラを選択してください");
      if (!needPermission) cameras.forEach((d,i) => option(d.deviceId, (i+1) + " · " + (d.label || "カメラ")));
      const found = cameras.some(d => d.deviceId === preferred);
      if (!needPermission && found) device.value = preferred;
      else if (!needPermission && !preferred && cameras.length === 1) device.value = cameras[0].deviceId;
      device.disabled = needPermission || !cameras.length;
      check.disabled = !needPermission && !device.value;
      status.textContent = needPermission ? "一覧を取得するためにカメラを一時的に起動し、すぐに停止します。"
        : !cameras.length ? "カメラがありません。接続後に一覧を更新してください。"
        : preferred && !found ? "前のカメラがありません。別のカメラを選んでください。"
        : "カメラと画質を選び、プレビューで映像を確認してください。";
    } catch (error) {
      if (token === listing) status.textContent = cameraError(error);
    } finally {
      if (token === listing) refresh.disabled = false;
    }
  }

  function reload() {
    const preferred = device.value;
    clearPreview();
    device.disabled = true;
    return list(preferred);
  }
  refresh.onclick = reload;
  device.onchange = quality.onchange = () => {
    if (refresh.disabled || needPermission) return;
    clearPreview();
    check.disabled = !device.value;
    status.textContent = "選んだ設定でプレビューを確認してください。";
  };
  mirror.onchange = () => preview.classList.toggle("camera-mirror", mirror.checked);

  check.onclick = async () => {
    clearPreview();
    const token = request, id = device.value, height = Number(quality.value);
    check.disabled = true;
    status.textContent = "カメラを起動しています…";
    try {
      if (needPermission) {
        const temporary = await media.getUserMedia({video:true, audio:false});
        try {
          if (token !== request) return;
          permissionStream = temporary;
          await list(savedId(), true);
          if (permissionStream === temporary) permissionStream = null;
        } finally { temporary.getTracks().forEach(t => t.stop()); }
        return;
      }
      const stream = await media.getUserMedia({
        audio:false, video:{deviceId:{exact:id}, width:{ideal:widths[height]}, height:{ideal:height}, frameRate:{ideal:15}}
      });
      const [track] = stream.getVideoTracks();
      for (const t of stream.getTracks()) if (t !== track || token !== request) t.stop();
      if (token !== request) return;
      candidate = track;
      if (!valid(track,id)) {
        clearPreview();
        status.textContent = "選択したカメラと一致しません。一覧を更新してください。";
        return;
      }
      track.addEventListener("ended", () => {
        if (candidate !== track) return;
        clearPreview();
        status.textContent = "カメラが停止しました。一覧を更新してください。";
      }, {once:true});
      preview.srcObject = stream;
      await preview.play();
      if (token !== request) return;
      if (!valid(track,id) || !preview.videoWidth) throw new Error();
      hideOverlay = overlay?.show(preview);
      $("cameraPlaceholder").classList.add("hidden");
      status.textContent = "取得映像　" + preview.videoWidth + " × " + preview.videoHeight + (testOnly ? "　確認後は閉じてください。" : "　映像を確認してから共有してください。");
      send.disabled = testOnly;
    } catch (error) {
      if (token !== request) return;
      clearPreview();
      status.textContent = cameraError(error);
    }
  };
  media?.addEventListener?.("devicechange", async () => {
    const track = candidate;
    if (!track) return;
    try {
      const devices = await media.enumerateDevices();
      if (candidate === track && !devices.some(d => d.kind === "videoinput" && d.deviceId === device.value)) {
        clearPreview();
        status.textContent = "選んだカメラが外れました。一覧を更新してください。";
      }
    } catch { /* 取得できない場合はトラックの終了を監視する */ }
  });
  send.onclick = () => {
    if (testOnly || send.disabled) return;
    if (!valid(candidate,device.value) || candidate.muted) {
      clearPreview();
      status.textContent = "カメラの映像が途切れました。もう一度確認してください。";
      return;
    }
    approved.set(candidate,{id:device.value, mirror:mirror.checked, name:device.selectedOptions[0].textContent});
    finish(candidate);
  };
  function savedId() {
    try { return browser.localStorage.getItem(storageKey); } catch { return null; }
  }
  function cancel() { finish(); }
  $("cameraCancel").onclick = cancel;
  dialog.oncancel = event => { event.preventDefault(); cancel(); };
  dialog.onclose = () => { if (!dialog.open) cancel(); };
  browser.window.addEventListener("pagehide", cancel);
  return {
    choose(notice, current, composition = null, previewOnly = false) {
      if (resolveChoice) return Promise.resolve(null);
      testOnly = previewOnly;
      send.hidden = $("cameraStop").hidden = $("cameraSendHint").hidden = testOnly;
      $("cameraCancel").textContent = testOnly ? "閉じる" : "キャンセル";
      overlay = composition;
      $("cameraTitle").textContent = testOnly ? "カメラの動作確認" : overlay ? "画面にカメラを追加" : "カメラを選ぶ";
      $("overlayOptions").hidden = !overlay;
      if (overlay) $("overlayOptions").append($("overlayControls"));
      mirror.parentElement.hidden = !!overlay;
      preview.hidden = !!overlay;
      $("cameraNotice").textContent = notice;
      status.textContent = "カメラを探しています…";
      device.replaceChildren();
      device.disabled = true;
      mirror.checked = !overlay && !!approved.get(current)?.mirror;
      mirror.onchange();
      dialog.showModal();
      void list(approved.get(current)?.id || savedId());
      return new Promise(resolve => { resolveChoice = resolve; });
    },
    cancel,
    matches: track => valid(track,approved.get(track)?.id),
    settings: track => approved.get(track),
    remember(track) {
      try { browser.localStorage.setItem(storageKey,approved.get(track).id); } catch { /* 保存不可でも共有できる */ }
    }
  };
}
