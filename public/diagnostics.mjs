import { createVideoTrend } from "./video-trend.mjs";

// 表示・書き出しには固定の分類と数値だけを使う。例外本文やリクエストは保持しない。
const stages = {
  config:"設定取得", session:"会話の開始", rtc:"通話接続", usage:"利用記録", costs:"料金集計", limits:"利用上限",
  diary:"日記作成", check:"接続確認", local:"PCフォルダ", cache:"端末の一時保存",
  put:"R2 テキスト保存", "mpu-create":"R2 録画開始", "mpu-part":"R2 録画送信",
  "mpu-complete":"R2 録画確定", "mpu-abort":"R2 送信中止", video:"録画", probe:"設定の再確認"
};
const causes = {
  offline:["オフライン","ネットワークに接続し、送信待ちの状態を確認してください。"],
  network:["通信またはログインの問題","接続を確認し、別タブでログインを確認してください。"],
  access:["ログインが必要","「ログインを確認」から元の利用者でログインしてください。"],
  auth:["サービスの認証エラー","管理者にサービスの接続設定の確認を依頼してください。"],
  denied:["アクセス拒否","管理者に利用権限の確認を依頼してください。"],
  localTimeout:["フォルダの応答待ちの時間切れ","PC の保存先を確認し、保存結果が不明な場合はダウンロードした控えを残してください。"],
  timeout:["応答待ちの時間切れ","通信を確認し、保存結果を確認してから再試行してください。"],
  busy:["利用上限またはリクエスト集中","利用上限を確認し、時間を置いてください。"],
  server:["サーバー側のエラー","再試行が続く場合は未保存のファイルをダウンロードし、管理者に連絡してください。"],
  size:["容量制限","ファイルをダウンロードし、送信サイズを確認してください。"],
  STORE_CHANGED:["保存先が変更されました","元の利用者でログインし、元の保存先を確認してください。"],
  FOLDER_TRASHED:["記録はごみ箱にあります","履歴で対象を確認し、必要なら復元してから再送してください。"],
  FOLDER_PURGED:["完全削除済み","同じ会話には再送できません。必要なファイルをダウンロードしてください。"],
  conflict:["保存内容の競合","手元の控えを残し、履歴の最新版を確認してください。"],
  invalid:["保存結果を確認できません","手元の控えを残し、保存先のファイルとサイズを確認してください。"],
  permission:["フォルダの許可不足","フォルダの書き込み許可を確認し、未保存のファイルをダウンロードしてください。"],
  quota:["端末の容量不足","空き容量とサイトの保存容量を確認してください。"],
  disk:["端末への保存失敗","書き込み許可と空き容量を確認し、未保存のファイルをダウンロードしてください。"],
  disconnected:["通話が切断されました","再接続の状態を確認し、終了した場合は未保存の記録を確認してください。"],
  pressure:["録画の保持量が上限に到達","録画をダウンロードするか保存完了を待ってから録画を再開してください。"],
  unavailable:["R2 の設定を確認できません","R2 の設定と元の利用者のログインを確認してください。"],
  failed:["処理に失敗しました","画面の案内と未保存の記録を確認してください。"],
  recovered:["再接続に成功",""], saved:["保存を確認",""], response:["応答を確認",""]
};
const targets = new Map([["transcript.md","文字起こし"],["project.json","案件名"],["diary.md","作業日記"]]);
function targetFor(file) {
  if (!file) return null;
  if (file.endsWith(".vtt")) return "字幕";
  if (/\.(webm|mp4)$/.test(file)) return "録画";
  return targets.get(file) ?? null;
}
const codes = new Set(["STORE_CHANGED","FOLDER_TRASHED","FOLDER_PURGED","invalid","pressure","disconnected","unavailable"]);
function classify(stage,error,offline) {
  if (codes.has(error.code)) return error.code;
  if (error.name === "QuotaExceededError") return "quota";
  if (stage === "local" && error.localTimeout) return "localTimeout";
  if (stage === "local" && error.name === "NotAllowedError") return "permission";
  if (stage === "cache" || stage === "local") return "disk";
  if (error.name === "AbortError" || error.name === "TimeoutError" || error.status === 408 || error.status === 504) return "timeout";
  if (error.status === 401) return error.access ? "access" : "auth";
  if (error.status === 403) return "denied";
  if (error.status === 409) return "conflict";
  if (error.status === 413) return "size";
  if (error.status === 429) return "busy";
  if (error.status >= 500) return "server";
  if (error.network || error.name === "TypeError") return offline ? "offline" : "network";
  return "failed";
}

export function createDiagnostics({document,navigator,fetch,snapshot,snapshotPrefix,download}) {
  const $ = id => document.getElementById(id);
  const history = [];
  const trend = createVideoTrend($);
  let clearedAt;
  function videoSample(time, metrics, mix, first) {
    if (clearedAt != null && time <= clearedAt) return;
    clearedAt = null;
    trend.add(time, metrics, mix, first);
    if (trend.length) $("clearHealth").disabled = false;
  }
  function resetVideo() {
    clearedAt = null;
    trend.clear();
    render();
  }
  let scopes = new WeakMap();
  function scope(session,file) {
    if (!session) return null;
    if (!scopes.has(session)) scopes.set(session,new Map());
    const map = scopes.get(session);
    if (!map.has(file)) map.set(file,Symbol());
    return map.get(file);
  }
  function describe(row) {
    return stages[row.stage]+(row.target && ["put","local"].includes(row.stage) ? "（"+row.target+"）" : "");
  }
  function render() {
    const last = history[0];
    $("healthSummary").textContent = last ? describe(last)+" ・ "+causes[last.cause][0] : "障害履歴なし";
    $("healthList").replaceChildren(...history.map(row=>{
      const li = document.createElement("li");
      const [label,hint] = causes[row.cause];
      li.textContent = new Date(row.time).toLocaleTimeString("ja-JP")+"　"+describe(row)+" ・ "+label+
        (row.status ? " (HTTP "+row.status+")" : "")+(row.count>1 ? " ×"+row.count : "");
      if (hint) {
        const help = document.createElement("small");
        help.textContent = hint;
        li.append(help);
      }
      return li;
    }));
    $("clearHealth").disabled = !last && !trend.length && !$("healthResult").textContent;
  }
  function record(stage,cause,key,target,status=null) {
    if (!Object.hasOwn(stages,stage)) return;
    const last = history[0];
    const time = new Date().toISOString();
    if (last && last.stage===stage && last.cause===cause && last.key===key && last.status===status) {
      last.time = time;
      last.count++;
    } else {
      history.unshift({stage,cause,time,key,target,status,count:1});
      if (history.length>40) history.pop();
    }
    render();
  }
  function fail(stage,error={},session,file) {
    error ??= {};
    const status = Number.isInteger(error.status) && error.status>=400 && error.status<=599 ? error.status : null;
    record(stage,classify(stage,error,navigator.onLine===false),scope(session,file),targetFor(file),status);
  }
  function ok(stage,session,file) {
    if (!history.length || (session && !scopes.get(session)?.has(file))) return;
    const key = scope(session,file);
    const last = history.find(row=>row.key===key && (row.stage===stage ||
      (stage==="mpu-complete" && ["mpu-create","mpu-part"].includes(row.stage))));
    if (!last || !causes[last.cause][1]) return;
    record(stage,stage==="rtc" ? "recovered" : session && stage!=="mpu-abort" ? "saved" : "response",key,last.target);
  }
  function refresh() {
    trend.render();
    const state = snapshot();
    const v = state.video;
    const fields = v && [
      "映像 "+v.mode+(v.degraded == null ? "" : v.degraded ? "（通信悪化）" : "（通信悪化の兆候なし）"),
      v.viaPeer && "接続側から測定",
      v.width && "送信 "+v.width+" × "+v.height,
      v.fps != null && v.fps+" fps",
      v.sentKbps != null && "送信実測 "+v.sentKbps+" kbps",
      v.rttMs != null && "往復 "+v.rttMs+" ms",
      v.lossPercent != null && "損失 "+v.lossPercent+"%",
      v.availableKbps != null && "推定送信帯域 "+v.availableKbps+" kbps",
      v.bandwidthLimited && "帯域制限あり"
    ];
    const wait = state.videoWait === "settings" ? "送信画質の変更待ち" :
      state.videoWait === "stats" ? "映像統計の応答待ち" : "";
    $("videoHealth").textContent = [wait, ...(fields || [])].filter(Boolean).join(" ・ ") || "映像の通信統計なし";
    const mix = state.composition;
    const load = [
      v?.cpuLimited && "CPU 負荷による画質制限あり",
      v?.encodeSlow && "エンコード遅延あり",
      v?.encodeMs != null && "エンコード平均 "+v.encodeMs+" ms/枚",
      mix && `合成描画 ${mix.drawFps} fps（目標 ${mix.targetFps} fps）・ 平均 ${mix.drawMs} ms/回`
    ].filter(Boolean);
    $("videoLoad").hidden = !load.length;
    $("videoLoad").textContent = load.join(" ・ ");
    $("healthState").textContent = (navigator.onLine===false ? "オフライン" : "ブラウザーはオンライン")+
      " ・ "+state.call+" ・ R2 再試行待ち "+state.waiting+" 件 ・ 保存エラー "+state.errors+" 件";
  }
  $("clearHealth").onclick = () => {
    history.length = 0;
    clearedAt = Date.now();
    trend.clear();
    scopes = new WeakMap();
    $("healthResult").textContent = "";
    render();
    refresh();
  };
  $("saveHealth").onclick = () => {
    const {call,waiting,transfers,errors,reconnectAttempts,unsaved,waitingBytes,video,videoWait,composition} = snapshot();
    const report = {
      generatedAt:new Date().toISOString(),online:navigator.onLine!==false,
      call,waiting,transfers,errors,reconnectAttempts,unsaved,waitingBytes,
      video:video ?? null, videoWait:videoWait ?? null, composition:composition ?? null,
      videoTrend:trend.exportRows(),
      events:history.map(({time,stage,cause,status,count,target})=>({time,stage,cause,status,count,target,label:causes[cause][0]}))
    };
    download(new Blob([JSON.stringify(report,null,2)],{type:"application/json"}),"coach-diagnostics.json");
  };
  // 設定だけを読み取り、既存の待機解除や再送、保存先の切り替えは行わない。
  $("probeHealth").onclick = async () => {
    const button = $("probeHealth"), result = $("healthResult");
    if (button.disabled) return;
    button.disabled = true;
    result.textContent = "ログインと保存先の設定を確認中…";
    const ctl = new AbortController();
    const timer = setTimeout(()=>ctl.abort(),10000);
    try {
      const res = await fetch("/api/config",{cache:"no-store",signal:ctl.signal});
      if (!res.ok) throw {status:res.status,access:res.headers.get("X-Access-Login")==="required"};
      const cfg = await res.json();
      if (typeof cfg?.store !== "boolean" || (cfg.store && !cfg.storePrefix)) throw {network:true};
      const expected = snapshotPrefix();
      if (expected && !cfg.store) throw {code:"unavailable"};
      if (expected && cfg.storePrefix!==expected) throw {code:"STORE_CHANGED"};
      result.textContent = "設定を取得できました。"+(cfg.store ? "R2 は設定済みです。" : "R2 は未設定または利用できません。")+"書き込みは試していません。";
      ok("probe");
    } catch (e) {
      const error = ctl.signal.aborted ? {status:408} : e instanceof SyntaxError ? {network:true} : e;
      fail("probe",error);
      result.textContent = causes[classify("probe",error,navigator.onLine===false)].join("。");
    } finally { clearTimeout(timer); button.disabled = false; render(); refresh(); }
  };
  render();
  return {fail,ok,refresh,videoSample,resetVideo};
}
