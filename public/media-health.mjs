// 確認用の入力を通話や録画の音声グラフに接続しない。
export function createDeviceTests(browser,$,microphones,sharing,level) {
  const mic=$("testMic"), camera=$("testCamera"), meter=$("testLevel"), message=$("testMessage");
  let active;
  function stop(text="") {
    const test=active;
    if (!test) return;
    active=null;
    browser.window.clearInterval(test.interval);
    browser.window.clearTimeout(test.timeout);
    test.stream?.getTracks().forEach(t=>t.stop());
    void test.context?.close?.().catch(()=>{});
    mic.textContent="マイクをテスト";
    camera.disabled=false;
    microphones.lock(false);
    meter.hidden=true;
    meter.value=0;
    message.textContent=text;
  }
  mic.onclick=async()=>{
    if (active) return stop("マイクテストを終了しました。");
    if (!$("stop").disabled) return;
    const test=active={};
    mic.textContent="テストを停止";
    camera.disabled=true;
    microphones.lock(true);
    message.textContent="選択したマイクを確認しています…";
    try {
      const context=test.context=new browser.AudioContext();
      const stream=await microphones.acquire();
      if (active!==test) { stream.getTracks().forEach(t=>t.stop()); return; }
      test.stream=stream;
      const analyser=context.createAnalyser();
      analyser.fftSize=1024;
      context.createMediaStreamSource(stream).connect(analyser);
      test.timeout=browser.window.setTimeout(()=>{
        if (active===test) stop(test.heard?"入力を確認しました。":"入力を検出できません。マイクの選択とミュートを確認してください。");
      },10000);
      await context.resume();
      if (active!==test) return;
      meter.hidden=false;
      message.textContent="10秒間、声を出してみてください。録音・送信はしません。";
      test.interval=browser.window.setInterval(()=>{
        if (active!==test) return;
        if (stream.getAudioTracks()[0].readyState!=="live") return stop("マイクが切断されました。");
        const rms=level(analyser);
        meter.value=Math.min(1,rms*6);
        if (rms>.01 && !test.heard) {
          test.heard=true;
          message.textContent="入力を確認しました。テストは自動で終了します。";
        }
      },100);
    } catch { if (active===test) stop("マイクを確認できません。接続と使用許可を確認してください。"); }
  };
  camera.onclick=()=>sharing.previewCamera();
  function cancel() {
    stop();
    sharing.cancelPreview();
    message.textContent="";
  }
  browser.window.addEventListener("pagehide",cancel);
  return cancel;
}

// ミュート・待機・タブの休止時間を無音と誤判定しない。
export function createSilenceMonitor(output) {
  let since, previous;
  return (now,enabled,input)=>{
    if (!enabled || input>.0001 || now-previous>2000 || now<previous) since=undefined;
    previous=now;
    if (enabled && input<=.0001) since??=now;
    const text=since!=null && now-since>=20000 ? "マイクの入力が20秒以上ほぼ無音です。話している場合は入力機器とミュートを確認してください。" : "";
    if (output.textContent!==text) output.textContent=text;
  };
}

const MiB=1048576;
export function createRecordingMonitor(browser,$,limit) {
  const estimate=$("recordEstimate"), warning=$("spaceWarning");
  let current, free, checkedAt;
  async function checkSpace(record) {
    try {
      const {quota,usage}=await browser.navigator.storage.estimate();
      if (current!==record || !Number.isFinite(quota) || !Number.isFinite(usage)) return;
      free=Math.max(0,quota-usage);
    } catch { /* 概算を取得できない場合は表示しない */ }
  }
  return (record,held)=>{
    if (current!==record) {
      current=record;
      free=checkedAt=undefined;
    }
    if (!record) {
      estimate.hidden=true;
      estimate.textContent=warning.textContent="";
      return;
    }
    const now=browser.Date.now(), elapsed=now-record.startedAt;
    const next=record.bytes && elapsed>=5000 ? record.bytes*600000/elapsed : 0;
    const parts=[next ? "次の10分 約 "+(next/MiB).toFixed(1)+" MiB" : "録画容量を計測中…"];
    if (!record.mem && (record.local || record.r2)) {
      const compact=record.session.split && record.session.compactRecording &&
        (!record.r2 || record.r2.failed || record.r2.bufBytes<=16*MiB);
      const cap=compact ? 96*MiB : limit/2;
      const left=Math.max(0,cap-record.bytes);
      const byTime=record.session.split ? Math.max(0,record.session.split-elapsed) : Infinity;
      const ms=Math.min(byTime,next ? left*600000/next : Infinity);
      parts.push("次の分割まで"+(Number.isFinite(ms) ? " 約"+Math.ceil(ms/1000)+"秒" : "")+
        "（容量目安まで "+Math.ceil(left/MiB)+" MiB）");
    }
    const notes=[];
    if (held>=limit*.8) notes.push("未保存の録画がメモリ上限の80%以上です。保存待ちの録画を確認してください。");
    if ((record.session.keepLocalRecording || (record.r2 && record.session.keepPending)) && browser.navigator.storage?.estimate) {
      if (checkedAt==null || now-checkedAt>=30000 || now<checkedAt) {
        checkedAt=now;
        free=undefined;
        void checkSpace(record);
      }
      if (free!=null) {
        parts.push("ブラウザーの一時保存枠 残り約 "+Math.floor(free/MiB)+" MiB");
        if (free<Math.max(32*MiB,next)) notes.push("ブラウザーの一時保存枠が少なく、中断時に録画の控えを残せない可能性があります。");
      }
    }
    estimate.hidden=false;
    const message=notes.join(" ");
    if (warning.textContent!==message) warning.textContent=message;
    const text=parts.join(" ・ ");
    if (estimate.textContent!==text) estimate.textContent=text;
  };
}
