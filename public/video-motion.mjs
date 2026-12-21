export function createMotionMonitor({ window, document, Date, setTimeout }, { preview, log, markActive }) {
  // ===== 画面が変わらないとき映像を止める =====
  // 共有は続けたまま、送るのだけを止める。画面が変わるか、話しかけると、送るのを再開する。
  // 画面共有では、このページが裏のタブにいることが多いので、プレビューの <video> ではなく、
  // 使えるブラウザ（Chrome・Edge）では ImageCapture.grabFrame() でトラックから直接コマを取る。
  const MW = 96, MH = 54;
  const motionCanvas = document.createElement("canvas");
  motionCanvas.width = MW; motionCanvas.height = MH;
  const motionCtx = motionCanvas.getContext("2d", { willReadFrequently: true });
  const buffers = [new Uint8Array(MW * MH), new Uint8Array(MW * MH)];
  const pending = new WeakSet();
  let cancelGrab;
  let prevFrame, lastMotionAt = Date.now(), imageCapture, generation = 0, busy = false;
  function reset() {
    generation++;
    cancelGrab?.();
    busy = false;
    prevFrame = imageCapture = null;
    lastMotionAt = Date.now();
  }

  // タイムアウトや共有の切り替え後に届いたフレームも解放する。
  async function grab(capture, track) {
    // grabFrame 自体は中断できない。同じトラックで未完了の要求を重ねない。
    if (pending.has(track)) return null;
    const request = capture.grabFrame();
    pending.add(track);
    let timer, cancel, expired = false;
    try {
      const frame = request.then(bitmap => {
        pending.delete(track);
        if (!expired) return bitmap;
        bitmap.close?.();
        return null;
      }, error => {
        pending.delete(track);
        throw error;
      });
      const timeout = new Promise(resolve => {
        cancel = () => { expired = true; clearTimeout(timer); resolve(null); };
        cancelGrab = cancel;
        timer = setTimeout(cancel, 1500);
      });
      return await Promise.race([frame, timeout]);
    } finally {
      clearTimeout(timer);
      if (cancelGrab === cancel) cancelGrab = null;
    }
  }

  async function drawFrame(track, source, version) {
    if ((source === "screen" || source === "combined") && window.ImageCapture) {
      try {
        imageCapture ??= new window.ImageCapture(track);
        const bitmap = await grab(imageCapture, track);
        if (!bitmap) return false;
        try {
          if (version !== generation) return null;
          motionCtx.drawImage(bitmap, 0, 0, MW, MH);
          return true;
        } finally { bitmap.close?.(); }
      } catch {
        if (version !== generation) return null;
        log("grabFrame");
        imageCapture = null;
      }
    }
    // 裏のタブでは、ブラウザがプレビュー映像の描画を止めることがある。止まった映像を「変化なし」と取り違えないよう判断しない
    if (document.hidden || preview.readyState < 2) return null;
    motionCtx.drawImage(preview, 0, 0, MW, MH);
    return true;
  }

  // 静止時間をミリ秒で返す。比較できないときは休止も再開もしない。
  async function sample(track, source) {
    if (busy) return null;
    busy = true;
    const version = generation;
    try {
      const got = await drawFrame(track, source, version);
      if (version !== generation) return null;
      if (got === null) { reset(); return null; }
      if (!got) return null;
      const data = motionCtx.getImageData(0, 0, MW, MH).data;
      const gray = prevFrame === buffers[0] ? buffers[1] : buffers[0];
      for (let i = 0; i < gray.length; i++) gray[i] = (data[i * 4] * 3 + data[i * 4 + 1] * 6 + data[i * 4 + 2]) / 10;
      if (prevFrame) {
        // 画面は小さな変化（メニューが開く、文字が入る）が大事なので、平均ではなく「変わった点の数」で見る
        let changed = 0;
        for (let i = 0; i < gray.length; i++) if (Math.abs(gray[i] - prevFrame[i]) > 18) changed++;
        if (changed >= 4) { lastMotionAt = Date.now(); markActive(); }
      }
      prevFrame = gray;
      return Date.now() - lastMotionAt;
    } catch {
      if (version !== generation) return null;
      reset();
      log("motion");
      return null;
    } finally { if (version === generation) busy = false; }
  }
  return { sample, reset, restartTimer() { lastMotionAt = Date.now(); } };
}
