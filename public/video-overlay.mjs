import { createOverlayLayout } from "./overlay-layout.mjs";

// 描画が追いつかない場合だけ段階的に間引く。元のトラックと解像度は維持する。
export function createRenderPacer() {
  const rates = [15,10,5];
  let index=0, slow=0, fast=0;
  function reset() { slow=fast=0; }
  function sample(cost,gap) {
    const period=1000/rates[index];
    slow = cost>period*.4 || gap>period*1.6 ? slow+1 : 0;
    fast = cost<15 && gap<period*1.25 ? fast+1 : 0;
    if (slow>=8 && index<rates.length-1) index++;
    else if (fast>=60 && index>0) index--;
    else return false;
    reset();
    return true;
  }
  return {get fps(){return rates[index];},sample,reset};
}

// 選択中はダイアログを開く前の画面を使い、確認後にだけライブ映像を合成する。
export function prepareOverlay(browser, $, preview) {
  const {document, window, MediaStream} = browser;
  const snapshot = document.createElement("canvas");
  if (!snapshot.captureStream || !preview.videoWidth || !preview.videoHeight) return null;
  const scale = Math.min(1,1920/preview.videoWidth,1080/preview.videoHeight);
  const w = Math.max(2,Math.round(preview.videoWidth*scale/2)*2);
  const h = Math.max(2,Math.round(preview.videoHeight*scale/2)*2);
  // 確認欄は最大34rem。送信・録画用の解像度とは別に描画面積を抑える。
  const previewScale = Math.min(1,960/w,540/h);
  snapshot.width = Math.max(1,Math.round(w*previewScale));
  snapshot.height = Math.max(1,Math.round(h*previewScale));
  snapshot.getContext("2d").drawImage(preview,0,0,snapshot.width,snapshot.height);
  const layout = createOverlayLayout(browser, $);
  function fit(source,width,height) {
    const sw = source.videoWidth || source.width, sh = source.videoHeight || source.height;
    const zoom = Math.min(width/sw,height/sh);
    return {width:Math.round(sw*zoom),height:Math.round(sh*zoom)};
  }
  function draw(ctx, screen, camera, handle, screenChanged=true, cameraChanged=true) {
    const {mode, swapped, size, x, y} = layout.state;
    const [main,sub] = swapped ? [camera,screen] : [screen,camera];
    const mainChanged = swapped ? cameraChanged : screenChanged;
    const subChanged = swapped ? screenChanged : cameraChanged;
    function panel(source, left, available) {
      ctx.fillStyle = "#000";
      ctx.fillRect(left,0,available,h);
      const box = fit(source,available,h);
      ctx.drawImage(source,left+Math.round((available-box.width)/2),Math.round((h-box.height)/2),box.width,box.height);
    }
    if (mode === "split") {
      if (mainChanged) panel(main,0,w/2);
      if (subChanged) panel(sub,w/2,w/2);
      handle.sync(null);
      return;
    }
    // 小窓だけが動くときは背景を再利用。背景を描いたときは小窓も重ね直す。
    if (mainChanged) panel(main,0,w);
    const ratio = Number(size)/100;
    const {width,height} = fit(sub,w*ratio,h*ratio);
    const pad = Math.round(Math.min(w,h)*.025);
    const dx = w-2*pad-width, dy = h-2*pad-height;
    const left = pad+Math.round(x*dx), top = pad+Math.round(y*dy);
    ctx.fillStyle = "#fff";
    ctx.fillRect(left-2,top-2,width+4,height+4);
    ctx.drawImage(sub,left,top,width,height);
    handle.sync({x:left,y:top,width,height,dx,dy});
  }

  function show(camera) {
    const canvas = $("overlayPreview");
    canvas.width = snapshot.width;
    canvas.height = snapshot.height;
    const ctx = canvas.getContext("2d");
    ctx.scale(canvas.width/w,canvas.height/h);
    const handle = layout.bind(canvas,w,h);
    const render = () => draw(ctx,snapshot,camera,handle);
    let timer;
    function close() {
      handle.dispose();
      window.clearInterval(timer);
      canvas.hidden = true;
      canvas.width = 0;
    }
    try {
      render();
      canvas.hidden = false;
      timer = window.setInterval(render,100);
      return close;
    } catch (error) { close(); throw error; }
  }

  function start(screen, camera, valid, failed) {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d",{alpha:false});
    const [track] = canvas.captureStream(15).getVideoTracks();
    let disposed = false, timer, handle, back, front, previous;
    const pacer = createRenderPacer();
    // 描画を省いた回は数えない。描画処理の所要時間は GPU の完了待ちを含まない。
    let since, draws = 0, drawTime = 0, measured;
    function resetMetrics(now) {
      since = now;
      draws = drawTime = 0;
      measured = undefined;
    }
    function measure(now, cost) {
      if (since == null || now - since > 5000) resetMetrics(now);
      draws++;
      drawTime += cost;
      const elapsed = now - since;
      if (elapsed < 2000) return;
      measured = { drawFps: Math.round(draws * 10000 / elapsed) / 10,
        drawMs: Math.round(drawTime * 10 / draws) / 10 };
      since = now;
      draws = drawTime = 0;
    }
    function metrics() {
      if (!measured || window.performance.now() - since > 5000) return null;
      return { ...measured, targetFps: pacer.fps };
    }
    function schedule() {
      if (timer !== undefined) window.clearInterval(timer);
      previous=undefined;
      timer=window.setInterval(render,1000/pacer.fps);
    }
    let lastBack, lastFront, lastLayout, lastFull, blank = false;
    let backWidth, backHeight, frontWidth, frontHeight;
    function input(source) {
      const video = document.createElement("video");
      video.muted = video.playsInline = true;
      video.srcObject = new MediaStream([source]);
      return video;
    }
    // 再接続待ちは入力を保持する。最後の映像を残さず、合成とドラッグ操作を休止する。
    function suspend() {
      if (timer !== undefined) window.clearInterval(timer);
      timer = undefined;
      pacer.reset();
      resetMetrics();
      handle?.sync(null);
      if (!blank) ctx.clearRect(0,0,w,h);
      blank = true;
    }
    function dispose() {
      if (disposed) return;
      disposed = true;
      suspend();
      handle?.dispose();
      track.stop();
      if (back) back.srcObject = null;
      if (front) front.srcObject = null;
      canvas.width = 0;
    }
    function render() {
      if (disposed || timer === undefined) return;
      try {
        if (!valid()) { failed(track); return; }
        if (screen.muted || camera.muted || back.readyState < 2 || front.readyState < 2) {
          if (!blank) ctx.clearRect(0,0,w,h);
          blank = true;
          return;
        }
        // フレーム番号を取得できない環境や、統計が止まった場合でも描画を継続する。
        const a = back.getVideoPlaybackQuality?.().totalVideoFrames;
        const b = front.getVideoPlaybackQuality?.().totalVideoFrames;
        const now = window.performance.now();
        const gap=now-(previous??now);
        previous=now;
        // 統計が止まった入力も最低 500ms ごとに再取得する。サイズや配置の変更時は
        // 以前の映像が残らないよう、背景と小窓の両方を描き直す。
        const full = blank || !(a > 0 && b > 0) || lastLayout !== layout.revision ||
          now-lastFull >= 500 || backWidth !== back.videoWidth || backHeight !== back.videoHeight ||
          frontWidth !== front.videoWidth || frontHeight !== front.videoHeight;
        if (!full && a === lastBack && b === lastFront) return;
        draw(ctx,back,front,handle,full || a !== lastBack,full || b !== lastFront);
        if (full) {
          lastFull = now;
          backWidth = back.videoWidth;
          backHeight = back.videoHeight;
          frontWidth = front.videoWidth;
          frontHeight = front.videoHeight;
        }
        lastBack = a;
        lastFront = b;
        lastLayout = layout.revision;
        blank = false;
        const cost = window.performance.now() - now;
        if (gap > 1500) resetMetrics(now);
        measure(now, cost);
        if (document.visibilityState==="hidden" || gap>1500) pacer.reset();
        else if (pacer.sample(cost,gap)) schedule();
      } catch { failed(track); }
    }
    function resume() {
      if (disposed || timer !== undefined) return;
      // バックグラウンドで停止する requestAnimationFrame には依存しない。
      resetMetrics(window.performance.now());
      schedule();
      render();
    }
    try {
      handle = layout.bind(preview,w,h);
      back = input(screen);
      front = input(camera);
      Promise.all([back.play(),front.play()]).then(render, () => { if (!disposed) failed(track); });
      // 呼び出し側の管理対象になってから描画を開始する。
      return {screen,camera,track,dispose,suspend,resume,metrics,commit:layout.commit,get fps(){return pacer.fps;}};
    } catch (error) { dispose(); throw error; }
  }
  return {show,start,releaseSnapshot() { snapshot.width = 0; }};
}
