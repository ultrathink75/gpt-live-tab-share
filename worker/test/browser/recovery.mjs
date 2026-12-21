// Chrome の MediaRecorder、IndexedDB、Web Locks、BroadcastChannel を通す。
// 合成した入力と模擬サーバーを使う。利用者の画面・マイク・プロファイルには触れない。
import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {chromium} from "playwright-core";
import {readdirSync} from "node:fs";
import {fileURLToPath} from "node:url";

const origin = "https://coach.test";
const assets = new Set(readdirSync(new URL("../../../public/", import.meta.url), {withFileTypes:true})
  .filter(entry => entry.isFile() && /\.(html|m?js|css|svg)$/.test(entry.name))
  .map(entry => entry.name));
function fixtures() {
  if (location.origin !== "https://coach.test" || ["/history.html","/admin.html","/signed-in.html"].includes(location.pathname)) return;
  const state = window.fixture = {mode:"ok", prefix:"files/", received:[], parts:[]};
  navigator.mediaDevices.getDisplayMedia = async options => {
    state.displayOptions = options;
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 180;
    const context = canvas.getContext("2d");
    const background = options.cameraTest ? "#c62030" : "#164c42";
    let frame = 0;
    setInterval(() => {
      context.fillStyle = background;
      context.fillRect(0,0,320,180);
      context.fillStyle = "white";
      context.fillRect(frame++ % 280,40,40,40);
    },60);
    const stream = canvas.captureStream(15);
    const [track] = stream.getVideoTracks();
    const settings = track.getSettings.bind(track);
    const displaySurface = state.displaySurface || "browser";
    track.getSettings = () => ({...settings(),displaySurface});
    state.lastDisplay = track;
    return stream;
  };
  navigator.mediaDevices.getUserMedia = async () => {
    const audio = new AudioContext();
    const dest = audio.createMediaStreamDestination();
    const tone = audio.createOscillator();
    tone.connect(dest);
    tone.start();
    return dest.stream;
  };
  window.RTCPeerConnection = class extends EventTarget {
    iceGatheringState = "complete";
    addTrack(track) {
      state.connection = this;
      state.mic = track;
      return {replaceTrack:async next => {state.mic = next;}};
    }
    addTransceiver() {
      return {currentDirection:"sendonly",sender:{
        get track(){return state.sentTrack;},
        replaceTrack:async track=>{state.sentTrack=track;},
        getParameters:()=>({encodings:[{}]}),
        setParameters:async p=>{state.encoding=p.encodings[0];},
        getStats:async ()=>{
          const n=state.samples=(state.samples??0)+1;
          if (state.holdStats) await new Promise(resolve=>state.holdStats.push(resolve));
          return new Map([["out",{id:"out",type:"outbound-rtp",kind:"video",frameWidth:320,frameHeight:180,
            framesPerSecond:4.5,qualityLimitationReason:state.limited?"bandwidth":state.cpu?"cpu":"none",
            timestamp:n*3000,bytesSent:n*150000,framesEncoded:n*15,totalEncodeTime:n*.09}]]);
        }
      }};
    }
    createDataChannel() {
      const channel = Object.assign(new EventTarget(),{readyState:"open",send(){},close(){}});
      state.emit = event => channel.dispatchEvent(new MessageEvent("message",{data:JSON.stringify(event)}));
      return channel;
    }
    async createOffer() { return {sdp:"m=video"}; }
    async setLocalDescription(offer) { this.localDescription = offer; }
    async setRemoteDescription() { state.emit({type:"session.started"}); }
    close() {}
  };
  window.fetch = async (path, init = {}) => {
    const url = new URL(path,location.href);
    const json = (data,status=200) => Response.json(data,{status});
    if (url.pathname === "/api/limits" && state.limits) return json(state.limits);
    const userId=localStorage.getItem("fixtureOwner");
    if (url.pathname === "/api/costs" && userId) return json({db:true,userId,today:"2026-12-21",
      scope:url.searchParams.get("scope"),days:[{day:"2026-12-21",sessions:1,seconds:190,audio:60,video:60,standby:60}]});
    if (url.pathname === "/api/usage" && userId) {
      (state.usage ??= []).push(JSON.parse(init.body));
      if (state.rejectUsage) return json({},503);
      return json({ok:true,stored:true,concurrent:state.concurrent});
    }
    if (url.pathname === "/api/config") return json({db:!!userId,d1Required:localStorage.getItem("fixtureD1")==="required",userId,store:true,storePrefix:state.prefix,voices:["marin"],
      levels:{user:"利用者"},talks:{hint:"案内"},searchPresets:{web:"ウェブ"}});
    if (url.pathname === "/api/diary" && state.diaryReplies) return json(state.diaryReplies.shift());
    if (url.pathname === "/api/session") state.sessionPosted=JSON.parse(init.body);
    if (url.pathname === "/api/session") return json({rid:userId?crypto.randomUUID():"test",session:{id:"test"},transport:{sdp:"test"}},201);
    if (!url.pathname.startsWith("/api/store/")) return json({enabled:false});
    if (state.mode === "offline") throw new TypeError("offline");
    if (state.mode === "denied") return json({error:"テスト用の保存停止"},403);
    if (new Headers(init.headers).get("X-Store-Prefix") !== encodeURIComponent(state.prefix))
      return json({code:"STORE_CHANGED"},409);
    const file = url.searchParams.get("name");
    const base = {ok:true,key:state.prefix+file};
    switch (url.pathname.split("/").pop()) {
      case "put":
        state.received.push({file,text:init.body});
        return json({...base,size:new Blob([init.body]).size});
      case "mpu-create":
        state.parts = [];
        state.id = crypto.randomUUID();
        return json({...base,uploadId:"test",recordingId:state.id});
      case "mpu-part":
        state.parts.push(init.body);
        return json({...base,size:init.body.size,partNumber:Number(url.searchParams.get("part")),etag:"test"});
      case "mpu-complete": {
        const {recordingId,size} = JSON.parse(init.body);
        const video = new Blob(state.parts,{type:file.endsWith(".mp4") ? "video/mp4" : "video/webm"});
        if (recordingId !== state.id || size !== video.size) return json({error:"動画不一致"},409);
        state.received.push({file,video});
        return json({...base,recordingId,size});
      }
      case "mpu-abort": return json(base);
      default: return json({},404);
    }
  };
}

async function browserPages(t) {
  const browser = await chromium.launch({channel:"chrome",headless:true,chromiumSandbox:true});
  t.after(() => browser.close());
  const context = await browser.newContext({serviceWorkers:"block"});
  context.setDefaultTimeout(10000);
  const exceptions = [];
  context.on("page", page => page.on("pageerror", error => exceptions.push(error.message)));
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    const file = url.pathname.slice(1) || "index.html";
    if (url.origin !== origin || !assets.has(file)) return route.abort();
    return route.fulfill({path:fileURLToPath(new URL("../../../public/"+file,import.meta.url))});
  });
  await context.addInitScript(fixtures);
  async function open(history = false) {
    const page = await context.newPage();
    if (history === true) { await page.goto(origin+"/history.html"); return page; }
    await page.goto(origin);
    await page.locator("#start:enabled").waitFor();
    return page;
  }
  t.after(() => assert.deepEqual(exceptions,[]));
  return open;
}

async function setup(t,{failChecksum=false}={}) {
  const open = await browserPages(t);
  const original = await open();
  if (failChecksum) await original.evaluate(() => {
    crypto.subtle.digest = async () => { throw new Error("テスト用の照合エラー"); };
  });
  await original.locator("#storageSettings summary").click();
  await original.locator("#saveR2").check();
  await original.locator("#keepPending").check();
  await original.locator("#start").click();
  await original.waitForFunction(() => document.querySelector("#recordTime").classList.contains("recording") &&
    !document.querySelector("#recordTime").textContent.endsWith("00:00"));
  await original.evaluate(() => window.fixture.emit({type:"session.output_transcript.delta",delta:"手順Ａ",start_ms:0,end_ms:100}));
  await original.waitForFunction(() => document.querySelector("#transferList").textContent.includes("端末に途中保存"));
  await original.evaluate(() => window.fixture.emit({type:"session.input_transcript.delta",delta:"復元試験",start_ms:0,end_ms:100}));
  await original.waitForFunction(() => document.querySelector("#draftStatus").textContent.includes(".vtt"));
  return {original,open};
}

test("ブラウザータブからウィンドウに切り替え、画面全体はその都度の許可と確認を必要とする",async t => {
  const open = await browserPages(t);
  const page = await open();
  assert.equal(await page.locator("#shareTarget").count(),0);
  const share = page.locator("#screen");
  const status = page.locator("#liveSource");
  const sent = () => page.evaluate(()=>window.fixture.sentTrack?.getSettings().displaySurface);
  await page.locator("#autoRec").uncheck();
  await page.locator("#start").click();
  await status.filter({hasText:"ブラウザータブ共有中"}).waitFor();
  assert.equal(await page.evaluate(()=>window.fixture.displayOptions.monitorTypeSurfaces),"include");
  await page.evaluate(()=>{window.fixture.displaySurface="window";});
  await share.click();
  await status.filter({hasText:"ウィンドウ共有中"}).waitFor();
  assert.equal(await sent(),"window");
  await page.evaluate(()=>{window.fixture.displaySurface="monitor";});
  for (const allow of [false,true]) {
    let warning;
    page.once("dialog",dialog=>{warning=dialog.message();return allow ? dialog.accept() : dialog.dismiss();});
    await share.click();
    await page.locator("#videoStatus").filter({hasText:allow ? "画面全体を共有しています" : "共有をキャンセルしました"}).waitFor();
    assert.match(warning,/OpenAI[\s\S]*通知/);
    assert.equal(await page.evaluate(()=>window.fixture.displayOptions.monitorTypeSurfaces),"include");
    assert.equal(await sent(),allow ? "monitor" : "window");
    if (!allow) assert.equal(await page.evaluate(()=>window.fixture.lastDisplay.readyState),"ended");
  }
  await status.filter({hasText:"画面全体共有中"}).waitFor();
  assert.ok(await page.locator("#monitorWarning").isVisible());
  assert.equal(await page.locator("#resumeMonitor").isChecked(),false);
  await page.locator("#captureInfo").filter({hasText:"320 × 180"}).waitFor();
  await page.locator("#emergencyStop").click();
  assert.equal(await page.locator("#monitorWarning").isVisible(),false);
  assert.equal(await page.locator("#captureInfo").isVisible(),false);
  await status.filter({hasText:"音声のみ"}).waitFor();
  assert.equal(await page.evaluate(()=>window.fixture.lastDisplay.readyState),"ended");
});

test("旧形式の動画の末尾を別タブで差し替えると、同じ容量でも一括再送を止める",async t => {
  const open = await browserPages(t);
  const writer = await open();
  const write = end => writer.evaluate(end => new Promise((resolve,reject) => {
    const req = indexedDB.open("tab-coach-pending",1);
    req.onupgradeneeded = () => req.result.createObjectStore("files");
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction("files","readwrite");
      const video = new Blob([new Uint8Array(1024*1024),end],{type:"video/webm"});
      tx.objectStore("files").put(video,[window.fixture.prefix,"20261220-121212","recording-01.webm"]);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      req.result.close();
    };
  }),end);
  await write("a");
  const reader = await open();
  await reader.locator("#rescueAll").check();
  await reader.evaluate(() => {
    const checks = document.querySelector("#rescueChecks");
    const observer = new MutationObserver(() => {
      if (!checks.textContent.includes("99%")) return;
      observer.disconnect();
      window.fixture.checkLabel = checks.textContent;
      checks.querySelector("button").click();
    });
    observer.observe(checks,{childList:true,subtree:true});
  });
  reader.once("dialog",dialog=>dialog.accept());
  await reader.getByRole("button",{name:"端末から削除",exact:true}).click();
  await reader.locator("#rescueStatus").filter({hasText:"「端末から削除」は実行していません"}).waitFor();
  assert.match(await reader.evaluate(()=>window.fixture.checkLabel),/端末から削除.*会話開始.*recording-01.webm/);
  assert.equal(await reader.locator("#rescueChecks button").count(),0);
  assert.equal(await reader.locator("#rescueAll").isChecked(),true);
  await reader.evaluate(() => {
    const status = document.querySelector("#rescueRefreshStatus");
    const observer = new MutationObserver(() => {
      if (!status.textContent.includes("99%")) return;
      observer.disconnect();
      document.querySelector("#rescueRefreshStop").click();
    });
    observer.observe(status,{childList:true});
  });
  await reader.locator("#rescueRefresh").click();
  await reader.locator("#rescueRefreshStatus").filter({hasText:"更新前の一覧"}).waitFor();
  assert.equal(await reader.locator("#rescueAll").isChecked(),true);
  assert.equal(await reader.evaluate(()=>window.fixture.received.length),0);
  // 短い照合でも先頭 1 MiB を読み終えた時点で確実に停止する。
  await reader.evaluate(() => {
    const status = document.querySelector("#rescueStatus");
    const observer = new MutationObserver(() => {
      if (!status.textContent.includes("事前照合") || !status.textContent.includes("99%")) return;
      observer.disconnect();
      const stop = document.querySelector("#rescueStop");
      window.fixture.stopLabel = stop.textContent;
      stop.click();
    });
    observer.observe(status,{childList:true});
  });
  reader.once("dialog",dialog=>dialog.accept());
  await reader.locator("#rescueSend").click();
  await reader.locator("#rescueStatus").filter({hasText:"照合を停止しました"}).waitFor();
  assert.equal(await reader.evaluate(()=>window.fixture.stopLabel),"照合を停止");
  assert.equal(await reader.evaluate(()=>window.fixture.received.length),0);
  assert.equal(await reader.locator("#rescueAll").isChecked(),true);
  await write("b");
  reader.once("dialog",dialog=>dialog.accept());
  await reader.locator("#rescueSend").click();
  await reader.locator("#rescueStatus").filter({hasText:"保存内容が更新されました"}).waitFor();
  await reader.locator("#rescueSend:disabled").waitFor();
  assert.equal(await reader.evaluate(()=>window.fixture.received.length),0);
  await reader.waitForFunction(()=>!document.querySelector("#rescueAll").checked);
  assert.equal(await reader.locator("#rescueList li").count(),1);
});

for (const damage of ["断片の欠落","保存キーのずれ","同じ容量の内容への差し替え","文字データ混入"]) {
test("後続動画の"+damage+"で一括再送を止め、動画を残して字幕だけ再試行できる",async t => {
  const open = await browserPages(t);
  const writer = await open();
  await writer.evaluate(({damage,hash}) => new Promise((resolve,reject) => {
    const req = indexedDB.open("tab-coach-pending",1);
    req.onupgradeneeded = () => req.result.createObjectStore("files");
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction("files","readwrite");
      const files = tx.objectStore("files");
      const folder = [window.fixture.prefix,"20261220-121212"];
      const key = [...folder,"recording-01.webm"];
      files.put("WEBVTT",[...folder,"recording-01.vtt"]);
      if (damage==="文字データ混入") {
        files.put({format:"text",copyId:crypto.randomUUID(),text:"abc",bytes:3},key);
      } else {
        files.put({format:"chunks",copyId:crypto.randomUUID(),count:3,bytes:3,checksummed:!!hash},key);
        for (const part of damage==="断片の欠落" ? [1,3] : [1,2,3]) {
          const blob = new Blob([part===2 && damage==="同じ容量の内容への差し替え" ? "y" : "x"]);
          files.put({part,blob,bytes:part,sha256:hash ? [hash] : undefined},[...key,damage==="保存キーのずれ" && part>=2 ? part+1 : part]);
        }
      }
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      req.result.close();
    };
  }),{damage,hash:damage==="断片の欠落" ? null : createHash("sha256").update("x").digest("hex")});
  const reader = await open();
  await reader.locator("#rescueAll").check();
  await reader.locator("#diagnose").click();
  await reader.locator("#diagnosisStatus").filter({hasText:"診断完了"}).waitFor();
  const reason = damage==="文字データ混入" ? /保存形式/ : /断片 2/;
  assert.match(await reader.locator('#rescueList .diagnostic[data-result="broken"]').textContent(),reason);
  assert.equal(await reader.evaluate(()=>window.fixture.received.length),0);
  reader.on("dialog",dialog=>dialog.accept());
  await reader.locator("#rescueSend").click();
  await reader.locator("#rescueStatus").filter({hasText:"1件も送信していません"}).filter({hasText:reason}).waitFor();
  if (damage==="同じ容量の内容への差し替え") assert.match(await reader.locator("#rescueStatus").textContent(),/チェックサム/);
  assert.equal(await reader.evaluate(()=>window.fixture.received.length),0);
  await reader.locator("#rescueSelected").filter({hasText:"1 件選択"}).waitFor();
  await reader.locator("#rescueSend").click();
  await reader.locator("#rescueStatus").filter({hasText:"1 件の再送信が完了"}).waitFor();
  assert.deepEqual(await reader.evaluate(()=>window.fixture.received.map(f=>f.text)),["WEBVTT"]);
  await reader.reload();
  await reader.locator("#rescueList li").filter({hasText:"recording-01.webm"}).waitFor();
  assert.equal(await reader.locator("#rescueAll").isChecked(),false);
});
}

test("実録画を通信断から復元し、別タブの再送結果を元の画面に反映する",async t => {
  const {original,open} = await setup(t);
  const before = await original.evaluate(() => {
    window.fixture.mode = "offline";
    window.fixture.emit({type:"session.input_transcript.delta",delta:"終了直前",start_ms:110,end_ms:180});
    window.fixture.emit({type:"session.closed"});
    return window.fixture.received.length;
  });
  await original.waitForFunction(() => document.querySelectorAll("#transferList li").length === 3 &&
    Array.from(document.querySelectorAll("#transferList li")).every(row=>row.textContent.includes("端末に一時保存済み")));
  const other = await open();
  await other.locator("#rescueList li").nth(2).waitFor();
  await other.locator("#rescueList button").first().click();
  await other.locator("#rescueStatus").filter({hasText:"使用中"}).waitFor();
  await original.evaluate(() => {
    window.fixture.mode = "denied";
    window.dispatchEvent(new Event("online"));
  });
  await original.locator("#transferBox").waitFor({state:"hidden"});
  await original.waitForFunction(() => document.querySelectorAll("#savedList button").length === 6);
  await other.reload();
  const videoRow = other.locator("#rescueList li").filter({hasText:/\.(mp4|webm)/});
  await videoRow.getByRole("button",{name:"プレビュー"}).click();
  await other.locator("#filePreviewVideo").waitFor();
  await other.waitForFunction(() => document.querySelector("#filePreviewVideo").videoWidth === 320);
  await other.locator("#filePreviewVideo").evaluate(video => { video.muted = true; });
  const cues = other.locator("#filePreviewCues button:visible");
  await cues.nth(1).waitFor();
  assert.match(await cues.last().textContent(),/復元試験終了直前/);
  const search = other.getByRole("searchbox",{name:"字幕を検索"});
  await search.fill("手順a");
  assert.equal(await cues.count(),1);
  await cues.first().click();
  await other.waitForFunction(() => {
    const video = document.querySelector("#filePreviewVideo");
    const cue = video.textTracks[0].cues[0];
    return !video.paused && !video.seeking && cue.startTime > 0 && video.currentTime >= cue.startTime - .1 &&
      document.querySelector("#filePreviewCues button")?.getAttribute("aria-current") === "true";
  });
  await search.fill("見つからない単語");
  assert.equal(await cues.count(),0);
  await search.fill("");
  assert.equal(await cues.count(),2);
  await other.keyboard.press("Escape");
  await other.waitForFunction(() => !document.querySelector("#filePreviewVideo").hasAttribute("src"));
  assert.equal(await other.locator("#filePreviewVideo track, #filePreviewCues button").count(),0);
  await other.locator("#rescueList li").filter({hasText:"transcript.md"}).getByRole("button",{name:"プレビュー"}).click();
  await other.locator("#filePreviewText").filter({hasText:"復元試験終了直前"}).waitFor();
  const query = other.getByRole("searchbox",{name:"本文を検索"});
  const hit = other.locator("#filePreviewText mark");
  await query.fill("手順a");
  assert.equal(await hit.textContent(),"手順Ａ");
  await query.fill("復元試験");
  assert.equal(await hit.textContent(),"復元試験");
  await query.fill(".*");
  assert.equal(await hit.count(),0);
  assert.equal(await other.locator("#previewMatches").textContent(),"0 件");
  await other.locator("#filePreviewClose").click();
  await other.waitForFunction(()=>!document.querySelector("#previewQuery").value);
  assert.equal(await other.evaluate(()=>window.fixture.received.length),0);
  const type = other.locator("#rescueType");
  await type.selectOption("text");
  assert.equal(await other.locator("#rescueList li:visible").count(),2);
  assert.equal(await videoRow.isVisible(),false);
  await type.selectOption("all");
  await other.getByLabel("容量の小さい順に再送信").check();
  await other.locator("#rescueAll").check();
  await other.reload();
  await other.locator("#rescueRestored").filter({hasText:"3 件復元"}).waitFor();
  await other.locator("#rescuePlan summary").click();
  const plan = other.locator("#rescueOrder li");
  await plan.nth(2).waitFor();
  assert.match(await plan.last().textContent(),/\.(webm|mp4)/);
  await plan.last().getByRole("button").click();
  assert.equal(await plan.count(),2);
  assert.equal(await videoRow.getByRole("checkbox").isChecked(),false);
  await videoRow.getByRole("checkbox").check();
  assert.equal(await plan.count(),3);
  const order = await plan.evaluateAll(rows => rows.map(row=>row.textContent.match(/(?:recording-\d+|transcript)\.\w+/)[0]));
  assert.equal(await other.locator("#rescueAll").isChecked(),true);
  assert.equal(await other.locator("#rescueSmallFirst").isChecked(),true);
  // 送信順の最後にある動画だけを別タブで使用中にする。
  await original.evaluate(([folder,file]) => new Promise((ready,reject) => {
    const name = "tab-coach-pending/" + JSON.stringify([window.fixture.prefix,folder,file]);
    window.fixture.held = navigator.locks.request(name, () => new Promise(release => {
      window.fixture.release = release;
      ready();
    }));
    window.fixture.held.catch(reject);
  }),[await videoRow.getAttribute("data-folder"),order.at(-1)]);
  other.once("dialog",dialog=>dialog.accept());
  await other.locator("#rescueSend").click();
  await other.locator("#rescueStatus").filter({hasText:/1件も送信していません.*recording-01.*使用中/}).waitFor();
  assert.equal(await other.locator("#rescueAll").isChecked(),true);
  await original.evaluate(() => {
    window.fixture.release();
    return window.fixture.held;
  });
  assert.equal(await other.evaluate(()=>window.fixture.received.length),0);
  await other.context().setOffline(true);
  await other.locator("#rescueOffline").waitFor();
  assert.equal(await other.locator("#rescueSend").isDisabled(),true);
  await other.context().setOffline(false);
  await other.locator("#rescueSend:enabled").waitFor();
  assert.equal(await other.locator("#rescueAll").isChecked(),true);
  assert.equal(await other.evaluate(()=>window.fixture.received.length),0);
  other.once("dialog",dialog=>dialog.accept());
  await other.locator("#rescueSend").click();
  await other.locator("#rescueStatus").filter({hasText:"3 件の再送信が完了"}).waitFor();
  assert.deepEqual(await other.evaluate(()=>window.fixture.received.map(f=>f.file.split("/").at(-1))),order);
  await original.locator("#saveState").filter({hasText:"保存完了"}).waitFor();
  assert.equal(await original.locator("#savedList button").count(),0);
  assert.equal(await original.evaluate(()=>window.fixture.received.length),before);
  const result = await other.evaluate(async () => {
    const files = window.fixture.received;
    const video = document.createElement("video");
    video.muted = true;
    document.body.append(video);
    video.src = URL.createObjectURL(files.find(f=>f.video).video);
    try {
      await video.play();
      return {width:video.videoWidth,height:video.videoHeight,texts:files.filter(f=>f.text).map(f=>f.text)};
    } finally { video.pause(); video.remove(); URL.revokeObjectURL(video.src); }
  });
  assert.deepEqual([result.width,result.height],[320,180]);
  assert.equal(result.texts.length,2);
  for (const text of result.texts) assert.match(text,/復元試験終了直前/);
});

test("チェックサム計算ができない録画も端末に残り、確認してダウンロードできる",async t => {
  const {original,open} = await setup(t,{failChecksum:true});
  await original.locator("#transferList").filter({hasText:"照合不可"}).waitFor();
  await original.close();
  const next = await open();
  await next.locator("#rescueList li").filter({hasText:"未完了"}).filter({hasText:"照合不可"}).waitFor();
  await next.locator("#rescueFilter").selectOption("unverified");
  await next.locator("#rescueType").selectOption("video");
  const video = next.locator("#rescueList li:visible");
  assert.equal(await video.count(),1);
  assert.equal(await video.getByRole("checkbox").count(),0);
  assert.match(await video.textContent(),/未完了.*照合不可/);
  let prompt;
  next.once("dialog",dialog=>{prompt=dialog.message();return dialog.accept();});
  const pending = next.waitForEvent("download");
  await video.getByRole("button",{name:"ダウンロード"}).click();
  const download = await pending;
  assert.match(prompt,/チェックサム/);
  assert.ok(Buffer.concat(await (await download.createReadStream()).toArray()).length > 0);
  assert.equal(await next.evaluate(()=>window.fixture.received.length),0);
});

test("録画中にタブを閉じても未完了の動画と下書きをダウンロードできる",async t => {
  const {original,open} = await setup(t);
  await original.close();
  const next = await open();
  await next.locator("#rescueList li").nth(2).waitFor();
  assert.equal(await next.locator('[data-kind="draft"]').count(),2);
  assert.equal(await next.locator("#rescueList input").count(),0);
  await next.locator("#diagnose").click();
  await next.locator("#diagnosisStatus").filter({hasText:"診断完了"}).waitFor();
  assert.equal(await next.locator('#rescueList .diagnostic[data-result="limited"]').count(),3);
  await next.locator('#rescueList [data-kind="partial"]').getByRole("button",{name:"プレビュー"}).click();
  await next.locator("#filePreviewCueStatus").filter({hasText:"下書き"}).waitFor();
  await next.locator("#filePreviewClose").click();
  for (const kind of ["partial","draft"]) {
    const pending = next.waitForEvent("download");
    await next.locator('#rescueList [data-kind="'+kind+'"]').first().getByRole("button",{name:"ダウンロード"}).click();
    const download = await pending;
    assert.ok(download.suggestedFilename().includes("-"+kind+"-"));
    const stream = await download.createReadStream();
    const bytes = await stream.toArray();
    assert.ok(Buffer.concat(bytes).length > 0);
  }
});

test("作業履歴の2タブで競合を検出し、ごみ箱から復元する", async t => {
  const open = await browserPages(t);
  const a = await open(true), b = await open(true);
  const folder = "20261220-123456", name = folder+"/manual.md";
  let text = "初版", etag = "v1", trash = false;
  for (const page of [a,b]) await page.route("**/api/**",route=>{
    const req=route.request(), url=new URL(req.url());
    const json=(json,status=200)=>route.fulfill({json,status});
    switch(url.pathname) {
      case "/api/config": return json({store:true,storePrefix:"mine/"});
      case "/api/history": return json({
        files:trash===url.searchParams.has("trash") ? [{name,etag,size:Buffer.byteLength(text)}] : [],
        states:trash ? [{folder,version:"removed",changed:Date.now()}] : []
      });
      case "/api/history/file": return route.fulfill({body:text,headers:{"X-File-Version":etag}});
      case "/api/store/put":
        if (req.headers()["x-file-version"]!==etag) return json({code:"HISTORY_CHANGED",error:"更新されています"},409);
        text=req.postData(); etag="v2";
        return json({ok:true,key:"mine/"+name,size:Buffer.byteLength(text),etag});
      case "/api/history/delete": trash=true; return json({ok:true,count:1});
      case "/api/history/restore": trash=false; return json({ok:true,count:0});
      default:return route.abort();
    }
  });
  for (const page of [a,b]) {
    await page.locator("#cloud").click();
    await page.locator("#manual:enabled").waitFor();
  }
  await a.locator("#manual").fill("保存した内容");
  await a.locator("#save").click();
  await a.locator("#manualStatus").filter({hasText:"保存しました"}).waitFor();
  await b.locator("#manual").fill("別の下書き");
  await b.locator("#save").click();
  await b.locator("#manualStatus").filter({hasText:"更新されています"}).waitFor();
  assert.equal(await b.locator("#manual").inputValue(),"別の下書き");
  await b.locator("#manualConflict").filter({hasText:"保存した内容"}).waitFor();
  b.once("dialog",d=>d.accept());
  await b.getByRole("button",{name:"R2の内容を採用"}).click();
  assert.equal(await b.locator("#manual").inputValue(),"保存した内容");
  assert.equal(await b.locator("#manualConflict").isVisible(),false);
  a.once("dialog",d=>d.accept());
  await a.locator("#remove").click();
  await a.locator("#notice").filter({hasText:"移動しました"}).waitFor();
  await a.locator("#trashPanel summary").click();
  await a.locator("#trashLoad").click();
  await a.locator("#trashList button").filter({hasText:"復元"}).click();
  await a.locator("#trashStatus").filter({hasText:"復元しました"}).waitFor();
  await a.locator("#cloud").click();
  await a.locator("#manual:enabled").waitFor();
  assert.equal(await a.locator("#manual").inputValue(),"保存した内容");
});

test("通信悪化時は送信だけを軽量化し、録画と取得映像を保ったまま固定に戻す",async t=>{
  const open=await browserPages(t);
  const page=await open();
  await page.evaluate(()=>{window.fixture.limited=true;});
  await page.locator("#start").click();
  await page.locator("#recBadge:not(.hidden)").waitFor();
  await page.locator("#sendQuality").filter({hasText:"軽量"}).waitFor();
  const read=()=>page.evaluate(()=>({
    scale:window.fixture.encoding.scaleResolutionDownBy,
    fps:window.fixture.encoding.maxFramerate,
    width:window.fixture.lastDisplay.getSettings().width,
    recording:!document.getElementById("recBadge").classList.contains("hidden")
  }));
  assert.deepEqual(await read(),{scale:1,fps:1,width:320,recording:true});
  await page.locator("#videoSettings summary").click();
  await page.locator("#adaptiveQuality").uncheck();
  await page.locator("#sendQuality").filter({hasText:"固定"}).waitFor();
  assert.deepEqual(await read(),{scale:1,fps:2,width:320,recording:true});
  await page.locator("#stopVideo").click();
  await page.locator("#sendQuality").waitFor({state:"hidden"});
});

test("Chrome の WebRTC 送信側で画質の設定値を変更・復元できる",async t=>{
  const open=await browserPages(t);
  // 通話の模擬 API を注入しない同一オリジンのページで、ブラウザー本来の sender を使う。
  const page=await open(true);
  const profiles=await page.evaluate(async()=>{
    const {createVideoQuality}=await import("/video-quality.mjs");
    const canvas=document.createElement("canvas");
    canvas.width=1280;
    canvas.height=720;
    const [track]=canvas.captureStream(15).getVideoTracks();
    const a=new RTCPeerConnection({iceServers:[]}), b=new RTCPeerConnection({iceServers:[]});
    try {
      const {sender}=a.addTransceiver("video",{direction:"sendonly"});
      await a.setLocalDescription(await a.createOffer());
      await b.setRemoteDescription(a.localDescription);
      await b.setLocalDescription(await b.createAnswer());
      await a.setRemoteDescription(b.localDescription);
      await sender.replaceTrack(track);
      let loss=.1;
      const source={
        getParameters:()=>sender.getParameters(),
        setParameters:p=>sender.setParameters(p),
        getStats:async()=>new Map([
          ["video",{type:"outbound-rtp",kind:"video",remoteId:"remote"}],
          ["remote",{type:"remote-inbound-rtp",fractionLost:loss}]
        ])
      };
      const read=()=>{
        const e=sender.getParameters().encodings[0];
        return [e.maxFramerate,e.maxBitrate,e.scaleResolutionDownBy,track.getSettings().width];
      };
      const controller=createVideoQuality(()=>{});
      await controller.configure(source,"screen","normal",true);
      const steps=[read()];
      for(let i=0;i<4;i++) await controller.sample(i*3000);
      steps.push(read());
      loss=0;
      for(let i=4;i<14;i++) await controller.sample(i*3000);
      steps.push(read());
      return steps;
    } finally { track.stop(); a.close(); b.close(); }
  });
  assert.deepEqual(profiles,[[5,1000000,1,1280],[1,300000,2,1280],[5,1000000,1,1280]]);
});

test("壊れた保存キーと空の断片が混在しても、正常な文字起こしだけを再送できる",async t=>{
  const open = await browserPages(t);
  const writer = await open();
  await writer.evaluate(()=>new Promise((resolve,reject)=>{
    const req = indexedDB.open("tab-coach-pending",1);
    req.onupgradeneeded = () => req.result.createObjectStore("files");
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction("files","readwrite");
      const files = tx.objectStore("files");
      const dir = [window.fixture.prefix,"20261220-121212"];
      files.put("invalid",dir);
      files.put("invalid",[...dir,42]);
      files.put(null,[...dir,"recording-01.webm",1]);
      files.put("正常な本文",[...dir,"transcript.md"]);
      files.put("残す",[...dir,"transcript.md",1]);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      req.result.close();
    };
  }));
  const reader = await open();
  await reader.locator("#rescueIndexNotice").filter({hasText:"2 件"}).waitFor();
  assert.equal(await reader.locator("#rescueList li").count(),2);
  await reader.locator("#diagnose").click();
  await reader.locator('#rescueList .diagnostic[data-result="broken"]').filter({hasText:"断片 1"}).waitFor();
  await reader.locator("#rescueAll").check();
  reader.on("dialog",dialog=>dialog.accept());
  await reader.locator("#rescueSend").click();
  await reader.locator("#rescueStatus").filter({hasText:"1 件の再送信が完了"}).waitFor();
  assert.deepEqual(await reader.evaluate(()=>window.fixture.received.map(f=>f.text)),["正常な本文"]);
  await reader.reload();
  await reader.locator("#rescueIndexNotice").filter({hasText:"3 件"}).waitFor();
  assert.equal(await reader.locator("#rescueList li").count(),1);
});

for (const legacy of [false,true]) {
test((legacy ? "旧形式" : "識別子付き")+"の再送の応答を待つ間に別タブが同名の新版を保存しても、再読み込み後に新版を再送できる",async t=>{
  const open = await browserPages(t);
  const writer = await open();
  const write = text => writer.evaluate(({text,legacy})=>new Promise((resolve,reject)=>{
    const req = indexedDB.open("tab-coach-pending",1);
    req.onupgradeneeded = () => req.result.createObjectStore("files");
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction("files","readwrite");
      const key = [window.fixture.prefix,"20261220-121212","transcript.md"];
      tx.objectStore("files").put(legacy ? text : {format:"text",copyId:crypto.randomUUID(),text,bytes:6,updatedAt:123},key);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      req.result.close();
    };
  }),{text,legacy});
  await write("旧版");
  const reader = await open();
  reader.on("dialog",dialog=>dialog.accept());
  await reader.evaluate(()=>{
    const fetch = window.fetch;
    window.fetch = async (...args)=>{
      const response = await fetch(...args);
      if (String(args[0]).includes("/api/store/put"))
        await new Promise(resolve=>{window.fixture.finishPut=resolve;});
      return response;
    };
  });
  const send = reader.locator("#rescueList").getByRole("button",{name:"R2に再送信"});
  await send.click();
  await reader.waitForFunction(()=>!!window.fixture.finishPut);
  await write("新版");
  await reader.evaluate(()=>window.fixture.finishPut());
  await reader.locator("#rescueStatus").filter({hasText:"R2に保存しました"}).waitFor();
  assert.deepEqual(await reader.evaluate(()=>window.fixture.received.map(f=>f.text)),["旧版"]);
  assert.match(await reader.locator("#rescueStatus").textContent(),/送信後.*控え/);
  await reader.reload();
  await send.click();
  await reader.locator("#rescueStatus").filter({hasText:"R2に保存しました"}).waitFor();
  assert.deepEqual(await reader.evaluate(()=>window.fixture.received.map(f=>f.text)),["新版"]);
});
}

test("古い一覧から更新日時と容量が同じ新版の下書きを削除しない",async t=>{
  const open = await browserPages(t);
  const writer = await open();
  const write = text => writer.evaluate(text=>new Promise((resolve,reject)=>{
    const req = indexedDB.open("tab-coach-pending",1);
    req.onupgradeneeded = () => req.result.createObjectStore("files");
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction("files","readwrite");
      const key = [window.fixture.prefix,"20261220-121212","transcript.md",0];
      tx.objectStore("files").put({format:"text",text,bytes:6,updatedAt:123},key);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      req.result.close();
    };
  }),text);
  await write("旧版");
  const reader = await open();
  reader.on("dialog",dialog=>dialog.accept());
  const draft = reader.locator('#rescueList [data-kind="draft"]');
  await draft.waitFor();
  await write("新版");
  await draft.getByRole("button",{name:"端末から削除"}).click();
  await reader.locator("#rescueStatus").filter({hasText:"状態が変わりました"}).waitFor();
  await reader.reload();
  const pending = reader.waitForEvent("download");
  await draft.getByRole("button",{name:"ダウンロード"}).click();
  const download = await pending;
  assert.equal(Buffer.concat(await (await download.createReadStream()).toArray()).toString(),"新版");
  assert.equal(await reader.evaluate(()=>window.fixture.received.length),0);
});

for (const action of ["端末から削除","プレビュー","ダウンロード"]) {
test("別タブが未完了録画の中央だけを書き換えた場合に「"+action+"」を止めて更新後の動画を救出できる",async t=>{
  const open = await browserPages(t);
  const writer = await open();
  const write = first => writer.evaluate(first=>new Promise((resolve,reject)=>{
    const req = indexedDB.open("tab-coach-pending",1);
    req.onupgradeneeded = () => req.result.createObjectStore("files");
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction("files","readwrite");
      const key = [window.fixture.prefix,"20261220-121212","recording-01.webm"];
      for (const part of first ? [1,2,3] : [2]) {
        const blob = new Blob([first ? "a" : "b"]);
        tx.objectStore("files").put({part,bytes:part,updatedAt:123,blob},[...key,part]);
      }
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      req.result.close();
    };
  }),first);
  await write(true);
  const reader = await open();
  reader.on("dialog",dialog=>dialog.accept());
  const video = reader.locator('#rescueList [data-kind="partial"]');
  await video.waitFor();
  await write(false);
  await reader.locator("#diagnose").click();
  await video.locator(".diagnostic").filter({hasText:"一覧と状態が変わりました"}).waitFor();
  let downloads = 0;
  reader.on("download",()=>downloads++);
  await video.getByRole("button",{name:action}).click();
  await reader.locator("#rescueStatus").filter({hasText:"状態が変わりました"}).waitFor();
  assert.equal(await reader.locator("#filePreview").isVisible(),false);
  assert.equal(downloads,0);
  await reader.reload();
  const pending = reader.waitForEvent("download");
  await video.getByRole("button",{name:"ダウンロード"}).click();
  const download = await pending;
  assert.equal(Buffer.concat(await (await download.createReadStream()).toArray()).toString(),"aba");
  assert.equal(await reader.evaluate(()=>window.fixture.received.length),0);
});
}

test("Chromeの一時ファイル領域で2タブが同時保存しても変更を消さない",async t=>{
  const open = await browserPages(t);
  const pages = [await open(true),await open(true)];
  for (const page of pages) {
    await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle("20261220-101010",{create:true});
      await dir.getFileHandle("diary.md",{create:true});
      window.showDirectoryPicker = async () => dir;
    });
    await page.click("#local");
    await page.fill("#manual","下書き"+pages.indexOf(page));
  }
  await Promise.all(pages.map(p=>p.click("#save")));
  await Promise.all(pages.map(p=>p.waitForFunction(()=>!document.getElementById("save").disabled)));
  const conflicts = await Promise.all(pages.map(p=>p.isVisible("#manualConflict")));
  assert.equal(conflicts.filter(Boolean).length,1);
  const loser = pages[conflicts.indexOf(true)];
  const read = () => loser.evaluate(async () => {
    const file = await (await window.showDirectoryPicker()).getFileHandle("manual.md");
    return (await file.getFile()).text();
  });
  assert.equal(await read(),"下書き"+conflicts.indexOf(false));
  assert.equal(await loser.inputValue("#manual"),"下書き"+conflicts.indexOf(true));
  loser.once("dialog",d=>d.accept());
  await loser.getByRole("button",{name:"編集内容で上書き"}).click();
  await loser.locator("#manualConflict").waitFor({state:"hidden"});
  assert.equal(await read(),"下書き"+conflicts.indexOf(true));
});

test("手順書と案件名の下書きをChromeで再読み込みし、同名の別フォルダと区別する",async t=>{
  const open = await browserPages(t);
  const page = await open(true);
  await page.route("**/api/config",route=>route.fulfill({json:{userId:"local-editor"}}));
  async function select(parent) {
    await page.evaluate(async name=>{
      const root = await navigator.storage.getDirectory();
      const base = await root.getDirectoryHandle(name,{create:true});
      const dir = await base.getDirectoryHandle("20261220-101010",{create:true});
      await dir.getFileHandle("diary.md",{create:true});
      window.showDirectoryPicker = async () => dir;
    },parent);
    await page.click("#local");
    await page.locator("#manual:enabled").waitFor();
    if (!await page.isChecked("#keepDrafts")) await page.check("#keepDrafts");
    await page.locator("#draftStatus").filter({hasText:"自動保存はオン"}).waitFor();
  }
  await select("A");
  await page.fill("#manual","手順の下書き");
  await page.fill("#project","研修");
  await page.locator("#draftStatus").filter({hasText:"端末に保存しました"}).waitFor();
  page.once("dialog",d=>d.accept());
  await page.reload();
  assert.equal(await page.isChecked("#keepDrafts"),false);
  await select("B");
  assert.equal(await page.locator("#draftList details").count(),0);
  await select("A");
  await page.locator("#draftList summary").click();
  page.once("dialog",d=>d.accept());
  await page.getByRole("button",{name:"入力欄に復元"}).click();
  await page.locator("#draftStatus").filter({hasText:"端末に保存しました"}).waitFor();
  assert.equal(await page.inputValue("#manual"),"手順の下書き");
  assert.equal(await page.inputValue("#project"),"研修");
  await page.click("#save");
  await page.click("#assign");
  await page.locator("#draftStatus").filter({hasText:"未保存のテキストはありません"}).waitFor();
  await page.click("#refreshDrafts");
  assert.equal(await page.locator("#draftList details").count(),0);
});

test("Chromeで録画の確定後は、字幕の返事を待つ間も動画の保持量をゼロに戻す",async t=>{
  const open = await browserPages(t);
  const page = await open();
  await page.locator("#storageSettings summary").click();
  await page.check("#saveR2");
  await page.selectOption("#split","0");
  assert.ok(await page.isDisabled("#compactRecording"));
  await page.selectOption("#split","10");
  assert.ok(await page.isEnabled("#compactRecording"));
  await page.evaluate(()=>{
    const send = window.fetch;
    const hold = new Promise(resolve=>{ window.fixture.release = resolve; });
    window.fetch = async (path,init) => {
      const url = new URL(path,location.href);
      if (url.pathname==="/api/store/put" && url.searchParams.get("name")?.endsWith(".vtt")) {
        window.fixture.waiting = true;
        await hold;
      }
      return send(path,init);
    };
  });
  await page.click("#start");
  await page.waitForFunction(()=>/保持量 (?!0\.0 )/.test(document.querySelector("#queueInfo").textContent),null,{timeout:20000});
  await page.evaluate(()=>window.fixture.emit({type:"session.closed"}));
  await page.waitForFunction(()=>window.fixture.waiting && window.fixture.received.some(f=>f.video?.size>0));
  await page.waitForFunction(()=>document.querySelector("#queueInfo").textContent.includes("保持量 0.0 /"));
  assert.match(await page.textContent("#transferList"),/\.vtt/);
  await page.evaluate(()=>window.fixture.release());
  await page.locator("#transferBox").waitFor({state:"hidden"});
});

test("通信・保存の診断は保存先の変更を検出し、識別情報を含まないJSONを取得できる", async t=>{
  const open = await browserPages(t);
  const page = await open();
  await page.setViewportSize({width:390,height:844});
  await page.locator("#health summary").click();
  await page.evaluate(()=>{window.fixture.prefix="private-folder/";});
  await page.click("#probeHealth");
  await page.locator("#healthResult").filter({hasText:"保存先が変更"}).waitFor();
  assert.equal(await page.evaluate(()=>window.fixture.received.length),0);
  const pending = page.waitForEvent("download");
  await page.click("#saveHealth");
  const download = await pending;
  assert.equal(download.suggestedFilename(),"coach-diagnostics.json");
  const text = Buffer.concat(await (await download.createReadStream()).toArray()).toString();
  assert.doesNotMatch(text,/private-folder|files\/|coach.test/);
  assert.equal(JSON.parse(text).events[0].cause,"STORE_CHANGED");
  assert.equal(await page.locator("#health").evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  await page.click("#clearHealth");
  assert.equal(await page.locator("#healthList li").count(),0);
});

async function cameraPage(t, surface = "browser", startCall = true) {
  const open = await browserPages(t);
  const page = await open();
  await page.evaluate(surface => {
    const f = window.fixture, media = navigator.mediaDevices;
    f.displaySurface = surface;
    f.ids = ["desk","front"];
    f.inputs = [];
    f.tracks = [];
    media.enumerateDevices = async () => f.ids.map(deviceId => ({kind:"videoinput", deviceId, label:deviceId}));
    const microphone = media.getUserMedia;
    media.getUserMedia = async options => {
      if (!options.video) return microphone(options);
      f.inputs.push(options);
      if (f.denied) throw new DOMException("denied","NotAllowedError");
      const stream = await media.getDisplayMedia({cameraTest:true});
      const [track] = stream.getVideoTracks();
      const deviceId = f.override || options.video.deviceId?.exact || "front";
      track.getSettings = () => ({deviceId,width:320,height:180,frameRate:15});
      f.tracks.push(track);
      if (f.delay) await new Promise(resolve => { f.release = resolve; });
      return stream;
    };
    f.recorded = [];
    const start = MediaRecorder.prototype.start;
    MediaRecorder.prototype.start = function(...args) {
      start.apply(this,args);
      f.recorded.push(this.stream.getVideoTracks()[0]);
    };
  },surface);
  if (!startCall) return page;
  await page.locator("#start").click();
  await page.locator("#recBadge:not(.hidden)").waitFor();
  return page;
}

test("カメラのプレビューは送信・録画せず、確認したトラックだけを共有し、抜去時に停止する", async t => {
  const page = await cameraPage(t);
  const click = id => page.locator("#"+id).click();
  const preview = async id => {
    await page.locator("#cameraDevice").selectOption(id);
    await click("cameraCheck");
    await page.locator("#cameraSend:enabled").waitFor();
  };
  await click("camera");
  await preview("desk");
  await page.locator("#cameraQuality").selectOption("1080");
  assert.equal(await page.evaluate(()=>fixture.tracks[0].readyState),"ended");
  assert.ok(await page.locator("#cameraSend").isDisabled());
  await preview("front");
  await click("cameraMirror");
  assert.match(await page.locator("#cameraStatus").innerText(),/320 × 180/);
  assert.deepEqual(await page.evaluate(()=>fixture.inputs[1]),{
    audio:false,video:{deviceId:{exact:"front"},width:{ideal:1920},height:{ideal:1080},frameRate:{ideal:15}}
  });
  assert.ok(await page.evaluate(()=>fixture.recorded.length===1 && fixture.sentTrack===fixture.recorded[0]));
  await click("cameraSend");
  await page.waitForFunction(()=>fixture.recorded.length===2);
  assert.ok(await page.evaluate(()=>fixture.inputs.length===2 && fixture.sentTrack===fixture.tracks[1] &&
    fixture.recorded[1]===fixture.sentTrack && document.querySelector("#preview").classList.contains("camera-mirror")));
  await click("camera");
  assert.equal(await page.locator("#cameraDevice").inputValue(),"front");
  await preview("desk");
  await page.keyboard.press("Escape");
  assert.ok(await page.evaluate(()=>fixture.tracks[2].readyState==="ended" && fixture.sentTrack===fixture.tracks[1]));
  await click("camera");
  await preview("desk");
  await click("cameraSend");
  await page.waitForFunction(()=>fixture.recorded.length===3);
  assert.ok(await page.evaluate(()=>fixture.tracks[1].readyState==="ended" && fixture.sentTrack===fixture.tracks[3]));
  await page.evaluate(()=>{fixture.ids=["front"]; navigator.mediaDevices.dispatchEvent(new Event("devicechange"));});
  await page.locator("#videoStatus").filter({hasText:"カメラの接続が切れた"}).waitFor();
  assert.ok(await page.evaluate(()=>fixture.sentTrack===null && fixture.tracks.every(t=>t.readyState==="ended")));
  await click("camera");
  await page.locator("#cameraStatus").filter({hasText:"前のカメラ"}).waitFor();
  assert.equal(await page.locator("#cameraDevice").inputValue(),"");
});

test("カメラ許可・機器不一致・遅延した取得を扱い、キャンセルでウィンドウ共有を戻す", async t => {
  const page = await cameraPage(t,"window");
  const click = id => page.locator("#"+id).click();
  await page.evaluate(()=>{fixture.ids=[]; fixture.denied=true;});
  await click("camera");
  assert.equal(await page.evaluate(()=>fixture.sentTrack.enabled),false);
  await click("cameraCheck");
  await page.locator("#cameraStatus").filter({hasText:"許可されていません"}).waitFor();
  await page.evaluate(()=>{fixture.denied=false; fixture.ids=["desk","front"];});
  await click("cameraCheck");
  await page.locator("#cameraDevice").selectOption("desk");
  assert.equal(await page.evaluate(()=>fixture.tracks[0].readyState),"ended");
  await page.evaluate(()=>{fixture.override="front";});
  await click("cameraCheck");
  await page.locator("#cameraStatus").filter({hasText:"一致しません"}).waitFor();
  assert.ok(await page.locator("#cameraSend").isDisabled());
  await page.evaluate(()=>{fixture.override=null; fixture.delay=true;});
  await click("cameraCheck");
  await page.waitForFunction(()=>!!fixture.release);
  await click("cameraCancel");
  await page.evaluate(()=>fixture.release());
  await page.waitForFunction(()=>fixture.tracks.every(t=>t.readyState==="ended"));
  assert.ok(await page.evaluate(()=>fixture.sentTrack.enabled && fixture.sentTrack===fixture.recorded[0] && fixture.recorded.length===1));
});

test("カメラの確認中に機器が外れると共有を禁止し、選択画面から緊急停止できる", async t => {
  const page = await cameraPage(t);
  await page.locator("#camera").click();
  await page.locator("#cameraDevice").selectOption("desk");
  await page.locator("#cameraCheck").click();
  await page.locator("#cameraSend:enabled").waitFor();
  await page.evaluate(()=>{fixture.ids=["front"]; navigator.mediaDevices.dispatchEvent(new Event("devicechange"));});
  await page.locator("#cameraSend:disabled").waitFor();
  assert.equal(await page.evaluate(()=>fixture.tracks[0].readyState),"ended");
  await page.locator("#cameraRefresh").click();
  await page.locator("#cameraDevice").selectOption("front");
  await page.locator("#cameraCheck").click();
  await page.locator("#cameraSend:enabled").waitFor();
  await page.locator("#cameraStop").click();
  await page.locator("#cameraDialog").waitFor({state:"hidden"});
  await page.locator("#videoStatus").filter({hasText:"録画予約を解除"}).waitFor();
  assert.ok(await page.evaluate(()=>fixture.sentTrack===null && fixture.recorded[0].readyState==="ended" &&
    fixture.tracks.every(track=>track.readyState==="ended")));
});

test("共有プレビューを拡大・最大化・復元しても送信と録画は継続し、最大化中も停止できる", async t => {
  const page = await cameraPage(t);
  const stage = page.locator("#stage");
  const size = () => stage.boundingBox();
  const normal = await size();
  await page.locator("#sizeWide").click();
  const wide = await size();
  assert.ok(wide.width > normal.width && wide.height > normal.height);
  await page.locator("#sizeMax").click();
  await page.waitForFunction(()=>document.fullscreenElement === document.querySelector("#previewFrame"));
  const max = await size();
  assert.ok(max.width > wide.width && max.height > wide.height);
  assert.ok(await page.locator("#previewStop").isVisible());
  await page.locator("#sizeNormal").click();
  await page.waitForFunction(()=>!document.fullscreenElement);
  assert.equal((await size()).width,normal.width);
  assert.equal((await size()).height,normal.height);
  await page.evaluate(()=>{ document.querySelector("#previewFrame").requestFullscreen = async () => {throw new Error("disabled");}; });
  await page.locator("#sizeMax").click();
  assert.equal((await size()).width,page.viewportSize().width);
  await page.keyboard.press("Escape");
  assert.equal((await size()).width,normal.width);
  assert.ok(await page.evaluate(()=>fixture.recorded.length===1 && fixture.sentTrack===fixture.recorded[0] && fixture.sentTrack.readyState==="live"));
  await page.setViewportSize({width:390,height:700});
  await page.locator("#sizeMax").click();
  assert.equal((await size()).width,390);
  await page.locator("#previewStop").click();
  await page.waitForFunction(()=>fixture.sentTrack===null);
  assert.equal(await page.locator("#sizeNormal").getAttribute("aria-pressed"),"true");
});

async function dropConnection(page) {
  await page.evaluate(()=>{
    const peer = fixture.connection;
    peer.connectionState = "failed";
    peer.dispatchEvent(new Event("connectionstatechange"));
  });
  await page.locator("#liveSource").filter({hasText:"再接続中"}).waitFor();
}

test("マイクを通話前と通話中に選択し、変更失敗・ミュート・再接続時も選択を保つ", async t => {
  const open = await browserPages(t);
  const page = await open();
  await page.evaluate(()=>{
    const media = navigator.mediaDevices, original = media.getUserMedia;
    fixture.mics = [];
    media.enumerateDevices = async () => ["usb","internal","bad"].map(deviceId=>({kind:"audioinput",deviceId,label:deviceId}));
    media.getUserMedia = async options => {
      const id = options.audio.deviceId?.exact;
      const stream = await original();
      const [track] = stream.getAudioTracks();
      track.getSettings = () => ({deviceId:id==="bad" ? "other" : id});
      fixture.mics.push(track);
      return stream;
    };
  });
  await page.locator("#micRefresh").click();
  const device = page.locator("#micDevice");
  await device.selectOption("usb");
  await page.locator("#start").click();
  await page.locator("#recBadge:not(.hidden)").waitFor();
  assert.equal(await page.evaluate(()=>fixture.mic.getSettings().deviceId),"usb");
  await page.locator("#mute").click();
  assert.equal(await page.locator("#stateChip").getAttribute("role"),null);
  assert.equal(await page.locator("#micAnnouncement").getAttribute("role"),"status");
  assert.match(await page.locator("#micAnnouncement").textContent(),/ミュートしました/);
  await device.selectOption("internal");
  await page.waitForFunction(()=>fixture.mic.getSettings().deviceId==="internal" && !fixture.mic.enabled);
  assert.ok(await page.evaluate(()=>fixture.mics.at(-2).readyState==="ended"));
  await device.selectOption("bad");
  await page.waitForFunction(()=>document.querySelector("#micDevice").value==="internal" && fixture.mics.at(-1).readyState==="ended");
  assert.ok(await page.evaluate(()=>fixture.mic.readyState==="live" && !fixture.mic.enabled));
  await dropConnection(page);
  await page.locator("#liveSource").filter({hasText:"ブラウザータブ共有中"}).waitFor();
  assert.ok(await page.evaluate(()=>fixture.mic.getSettings().deviceId==="internal" && !fixture.mic.enabled));
});

async function addOverlay(page) {
  await page.waitForFunction(()=>document.querySelector("#preview").videoWidth>0);
  await page.locator("#addCamera").click();
  await page.locator("#cameraDevice").selectOption("desk");
  await page.locator("#cameraCheck").click();
  await page.locator("#overlayPreview").waitFor();
  await page.locator("#overlayPosition").selectOption("tl");
  await page.locator("#overlaySize").selectOption("36");
  await page.waitForFunction(()=>document.querySelector("#overlayPreview").getContext("2d").getImageData(20,20,1,1).data[0]>150);
  await page.locator("#cameraSend").click();
  await page.locator("#liveSource").filter({hasText:"＋カメラ共有中"}).waitFor();
}

test("同時配信の小窓を移動し、同じ合成映像を録画・再接続してカメラだけ停止する", async t => {
  const page = await cameraPage(t);
  await addOverlay(page);
  await page.waitForFunction(()=>fixture.recorded.length===2);
  assert.ok(await page.evaluate(()=>fixture.sentTrack===fixture.recorded[1] && fixture.recorded[0].readyState==="live" && fixture.tracks[0]!==fixture.sentTrack));
  await page.evaluate(()=>{
    const canvas = document.createElement("canvas");
    canvas.width=320;
    canvas.height=180;
    const ctx=canvas.getContext("2d",{willReadFrequently:true});
    fixture.red = (x,y)=>{
      ctx.drawImage(document.querySelector("#preview"),0,0);
      const [r,g]=ctx.getImageData(x,y,1,1).data;
      return r>g+80;
    };
  });
  await page.waitForFunction(()=>fixture.red(20,20) && !fixture.red(300,160));
  await page.locator("#overlayPosition").selectOption("br");
  await page.locator("#overlaySize").selectOption("18");
  await page.waitForFunction(()=>!fixture.red(20,20) && fixture.red(300,160) && !fixture.red(240,160));
  await dropConnection(page);
  await page.locator("#liveSource").filter({hasText:"＋カメラ共有中"}).waitFor();
  assert.ok(await page.evaluate(()=>fixture.sentTrack===fixture.recorded[1] && fixture.tracks.length===1));
  await page.locator("#removeCamera").click();
  await page.waitForFunction(()=>fixture.sentTrack===fixture.recorded[0] && fixture.tracks[0].readyState==="ended");
  assert.ok(await page.evaluate(()=>fixture.sentTrack.readyState==="live" && fixture.recorded[1].readyState==="ended"));
});

test("同時配信のカメラが外れたら画面・小窓・合成の全トラックを解放する", async t => {
  const page = await cameraPage(t,"window");
  await addOverlay(page);
  await page.evaluate(()=>{fixture.ids=[];navigator.mediaDevices.dispatchEvent(new Event("devicechange"));});
  await page.waitForFunction(()=>fixture.sentTrack===null);
  assert.ok(await page.evaluate(()=>[...fixture.tracks,...fixture.recorded].every(t=>t.readyState==="ended")));
});

test("画面全体の同時配信は録画を再確認し、許可なしの再接続では両入力を解放する", async t => {
  const page = await cameraPage(t);
  const prompts = [];
  page.on("dialog",dialog=>{prompts.push(dialog.message());return dialog.accept();});
  await page.evaluate(()=>{fixture.displaySurface="monitor";});
  await page.locator("#screen").click();
  await page.locator("#liveSource").filter({hasText:"画面全体共有中"}).waitFor();
  await page.evaluate(()=>{fixture.monitor=fixture.sentTrack;});
  await addOverlay(page);
  await page.waitForFunction(()=>fixture.recorded.length===3);
  assert.equal(prompts.filter(message=>message.includes("録画しますか")).length,2);
  assert.ok(await page.locator("#monitorWarning").isVisible());
  assert.equal(await page.locator("#resumeMonitor").isChecked(),false);
  await dropConnection(page);
  assert.ok(await page.evaluate(()=>[fixture.monitor,fixture.tracks[0],fixture.sentTrack].every(t=>t.readyState==="ended")));
  await page.locator("#liveSource").filter({hasText:"音声のみ"}).waitFor();
});

test("同時配信で左右分割・入れ替え・ドラッグ移動を録画中に行い、確認済みの配置だけ復元する",async t=>{
  const page = await cameraPage(t);
  await addOverlay(page);
  const mode = page.locator("#overlayMode"), swap = page.locator("#overlaySwap");
  await page.evaluate(()=>{
    const canvas = document.createElement("canvas");
    canvas.width=320;
    canvas.height=180;
    const ctx=canvas.getContext("2d",{willReadFrequently:true});
    fixture.cameraAt = (x,y)=>{
      ctx.drawImage(document.querySelector("#preview"),0,0);
      const [r,g]=ctx.getImageData(x,y,1,1).data;
      return r>g+80;
    };
  });
  await mode.selectOption("split");
  await page.waitForFunction(()=>!fixture.cameraAt(80,90) && fixture.cameraAt(240,90));
  assert.ok(await page.locator("#overlayPosition").isHidden());
  await swap.click();
  await page.waitForFunction(()=>fixture.cameraAt(80,90) && !fixture.cameraAt(240,90));
  await mode.selectOption("inset");
  await page.waitForFunction(()=>!fixture.cameraAt(30,30) && fixture.cameraAt(240,90));
  const handle=page.locator("#stage .overlayDrag");
  await page.locator("#preview").evaluate(el=>el.scrollIntoView({block:"center"}));
  await handle.hover();
  const rect=await handle.boundingBox();
  const frame=await page.locator("#preview").boundingBox();
  await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2);
  await page.mouse.down();
  await page.mouse.move(frame.x+frame.width/2,frame.y+frame.height/2,{steps:8});
  await page.mouse.up();
  await page.waitForFunction(()=>fixture.cameraAt(30,30) && !fixture.cameraAt(160,90));
  assert.equal(await page.locator("#overlayPosition").inputValue(),"free");
  assert.ok(await page.evaluate(()=>fixture.recorded.length===2 && fixture.sentTrack===fixture.recorded[1]));
  await page.locator("#removeCamera").click();
  await page.locator("#addCamera").click();
  assert.equal(await page.locator("#overlayPosition").inputValue(),"free");
  await page.locator("#overlayReset").click();
  assert.equal(await page.locator("#overlayPosition").inputValue(),"br");
  await page.locator("#cameraCancel").click();
  await page.locator("#addCamera").click();
  await page.locator("#cameraCheck").click();
  await page.locator("#overlayPreview").waitFor();
  await page.waitForFunction(()=>{
    const ctx=document.querySelector("#overlayPreview").getContext("2d");
    return ctx.getImageData(30,30,1,1).data[0]>150 && ctx.getImageData(160,90,1,1).data[0]<100;
  });
  const drag = page.locator("#cameraDialog .overlayDrag");
  const before = await drag.boundingBox();
  await drag.press("ArrowRight");
  await page.waitForFunction(x=>document.querySelector("#cameraDialog .overlayDrag").getBoundingClientRect().x>x,before.x);
  await page.locator("#cameraCancel").click();
  assert.equal(await page.locator(".overlayDrag").count(),0);
});

test("通話前は開始操作に絞り、通話中は警告と状態表示を映像の外に保つ",async t=>{
  const open=await browserPages(t);
  const page=await open();
  await page.setViewportSize({width:390,height:844});
  for(const id of ["rec","next","quiet","screen"]) assert.ok(await page.locator("#"+id).isHidden());
  const start = await page.locator("#start").boundingBox();
  assert.ok(start.width>250 && start.height<60);
  await page.locator("#start").click();
  await page.locator("#recBadge:not(.hidden)").waitFor();
  await page.locator("#warn.show").waitFor();
  for(const width of [390,320,1024,1440]){
    await page.setViewportSize({width,height:844});
    const preview=await page.locator("#preview").boundingBox();
    const warn=await page.locator("#warn").boundingBox();
    const badge=await page.locator("#recBadge").boundingBox();
    assert.ok(warn.y>=preview.y+preview.height && badge.y+badge.height<=preview.y);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"横にはみ出し "+width);
    assert.ok(await page.locator("#emergencyStop").isVisible());
  }
});

test("待機中に定期処理を残さず、診断と通話の開始時だけタイマーを動かす",async t=>{
  const open=await browserPages(t);
  const page=await open();
  await page.addInitScript(()=>{
    const interval=window.setInterval,clear=window.clearInterval;
    const active=window.activeTimers=new Map();
    window.setInterval=(fn,delay,...args)=>{
      const id=interval(fn,delay,...args);
      active.set(id,delay);
      return id;
    };
    window.clearInterval=id=>{active.delete(id);clear(id);};
  });
  await page.reload();
  await page.locator("#start:enabled").waitFor();
  assert.equal(await page.evaluate(()=>activeTimers.size),0);
  await page.locator("#health").evaluate(el=>el.open=true);
  await page.waitForFunction(()=>activeTimers.size===1);
  assert.deepEqual(await page.evaluate(()=>{
    const counts=[];
    for (const state of ["hidden","visible","visible"]) {
      Object.defineProperty(document,"visibilityState",{configurable:true,value:state});
      document.dispatchEvent(new Event("visibilitychange"));
      counts.push(activeTimers.size);
    }
    delete document.visibilityState;
    return counts;
  }),[0,1,1]);
  await page.locator("#health").evaluate(el=>el.open=false);
  await page.waitForFunction(()=>activeTimers.size===0);
  await page.locator("#shareFirst").uncheck();
  await page.locator("#start").click();
  await page.locator("#liveSource").filter({hasText:"音声のみ"}).waitFor();
  assert.ok(await page.evaluate(()=>Array.from(activeTimers.values()).includes(150)));
  await page.locator("#stop").click();
  await page.evaluate(()=>fixture.emit({type:"session.closed"}));
  await page.waitForFunction(()=>document.body.dataset.phase==="done" && activeTimers.size===0);
});

test("同時配信の描画とエンコードの負荷を表示し、停止後に測定値を消す",async t=>{
  const page=await cameraPage(t);
  await page.evaluate(()=>{fixture.cpu=true;});
  await addOverlay(page);
  await page.locator("#health summary").click();
  const load=page.locator("#videoLoad");
  await load.filter({hasText:"エンコード平均 6 ms/枚"}).waitFor();
  assert.match(await load.textContent(),/CPU 負荷.*合成描画 [0-9.]+ fps.*平均 [0-9.]+ ms/);
  await page.locator("#sentVideo").filter({hasText:"400 kbps"}).waitFor();
  assert.match(await page.textContent("#videoHealth"),/送信実測 400 kbps/);
  const pending=page.waitForEvent("download");
  await page.click("#saveHealth");
  const stream=await (await pending).createReadStream();
  const json=JSON.parse(Buffer.concat(await stream.toArray()).toString());
  assert.equal(json.video.cpuLimited,true);
  assert.equal(json.video.degraded,null);
  assert.ok(json.composition.drawFps>0);
  assert.ok(json.composition.drawMs>=0);
  await page.locator("#sendQuality").filter({hasText:"軽量／調整理由 CPU 制限"}).waitFor();
  assert.ok(await page.evaluate(()=>fixture.encoding.maxFramerate===8 &&
    fixture.encoding.scaleResolutionDownBy===1 && fixture.recorded.length===2 &&
    fixture.recorded.at(-1)===fixture.sentTrack && fixture.sentTrack.readyState==="live"));
  await page.evaluate(()=>{fixture.cpu=false;});
  await page.locator("#sendQuality").filter({hasText:"自動・通常"}).waitFor({timeout:25000});
  assert.ok(await page.evaluate(()=>fixture.encoding.maxFramerate===15 &&
    fixture.recorded.length===2 && fixture.recorded.at(-1)===fixture.sentTrack));
  assert.ok(json.videoTrend.some(row=>row.sentKbps===400 && row.cpuLimited && row.drawFps>0));
  await page.setViewportSize({width:375,height:812});
  await page.selectOption("#trendMetric","sentKbps");
  assert.ok(await page.locator("#videoTrend").evaluate(el=>el.scrollWidth<=el.clientWidth));
  assert.match(await page.textContent("#trendSummary"),/最大 400 kbps/);
  assert.ok(await page.getAttribute("#trendPath","d"));
  await page.click("#emergencyStop");
  await load.waitFor({state:"hidden"});
  assert.ok(await page.isVisible("#videoTrend"));
  await page.selectOption("#trendMetric","drawMs");
  assert.match(await page.textContent("#trendSummary"),/ms\/回/);
  await page.click("#clearHealth");
  assert.ok(await page.isHidden("#videoTrend"));
  assert.equal(await page.textContent("#sentVideo"),"");
});

test("合成の重複描画を省き、再接続待ちでは停止し、同じ出力で再開する", async t=>{
  const page=await cameraPage(t);
  await page.evaluate(()=>{
    fixture.frame=1;
    HTMLVideoElement.prototype.getVideoPlaybackQuality=()=>({totalVideoFrames:fixture.frame});
  });
  await addOverlay(page);
  await page.evaluate(()=>{
    const f=fixture;
    f.mix=f.sentTrack;
    f.draws=0;
    const ctx=f.mix.canvas.getContext("2d"), draw=ctx.drawImage;
    ctx.drawImage=function(...args){ f.draws++; return draw.apply(this,args); };
  });
  await page.evaluate(()=>fixture.frame++);
  await page.waitForFunction(()=>fixture.draws>=2);
  const count=await page.evaluate(()=>fixture.draws);
  await page.waitForTimeout(230);
  assert.equal(await page.evaluate(()=>fixture.draws),count);
  await page.locator("#overlaySwap").click();
  await page.waitForFunction(before=>fixture.draws>before,count);
  await dropConnection(page);
  const paused=await page.evaluate(()=>{fixture.frame++;return fixture.draws;});
  await page.waitForTimeout(600);
  assert.equal(await page.evaluate(()=>fixture.draws),paused);
  await page.locator("#liveSource").filter({hasText:"＋カメラ共有中"}).waitFor();
  await page.waitForFunction(before=>fixture.draws>before,paused);
  assert.ok(await page.evaluate(()=>fixture.sentTrack===fixture.mix && fixture.tracks.length===1));
  await page.locator("#emergencyStop").click();
  assert.equal(await page.locator(".overlayDrag").count(),0);
});

test("確認用の描画面積だけを制限し、合成の送信・録画解像度を保持する",async t=>{
  const page=await cameraPage(t);
  await page.waitForFunction(()=>document.querySelector("#preview").videoWidth>0);
  await page.evaluate(()=>{
    const preview=document.querySelector("#preview");
    Object.defineProperties(preview,{videoWidth:{value:1920},videoHeight:{value:1080}});
  });
  await page.locator("#addCamera").click();
  await page.locator("#cameraDevice").selectOption("desk");
  await page.locator("#cameraCheck").click();
  await page.locator("#overlayPreview").waitFor();
  assert.deepEqual(await page.locator("#overlayPreview").evaluate(c=>[c.width,c.height]),[960,540]);
  await page.locator("#cameraSend").click();
  await page.waitForFunction(()=>fixture.recorded.length===2);
  assert.deepEqual(await page.evaluate(()=>[fixture.sentTrack.canvas.width,fixture.sentTrack.canvas.height,
    fixture.sentTrack===fixture.recorded[1]]),[1920,1080,true]);
  assert.equal(await page.locator("#overlayPreview").evaluate(c=>c.width),0);
});

test("終了後に取得した画面スリープ防止のロックを解放する",async t=>{
  const open=await browserPages(t);
  const page=await open();
  await page.evaluate(()=>{
    fixture.requests=0;
    Object.defineProperty(navigator,"wakeLock",{value:{request(){
      fixture.requests++;
      return new Promise(resolve=>{
        fixture.grant=()=>resolve(Object.assign(new EventTarget(),{async release(){fixture.released=true;}}));
      });
    }}});
  });
  await page.locator("#shareFirst").uncheck();
  await page.locator("#start").click();
  await page.waitForFunction(()=>!!fixture.grant);
  await page.evaluate(()=>document.dispatchEvent(new Event("visibilitychange")));
  assert.equal(await page.evaluate(()=>fixture.requests),1);
  await page.locator("#stop").click();
  await page.evaluate(()=>fixture.emit({type:"session.closed"}));
  await page.waitForFunction(()=>document.body.dataset.phase==="done");
  await page.evaluate(()=>fixture.grant());
  await page.waitForFunction(()=>fixture.released);
});

test("日次の利用枠と映像の通信診断を狭い画面でも確認できる",async t=>{
  const page=await cameraPage(t);
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(()=>{
    window.fixture.limited=true;
    window.fixture.limits={enabled:true,day:"2026-12-21",scope:"global",maxMinutes:60,usedSeconds:3000,
      remainingSeconds:600,maxSessions:20,usedSessions:5,maxAI:30,usedAI:29};
  });
  await page.click("#quotaRefresh");
  await page.locator("#liveQuota.near").waitFor();
  assert.match(await page.textContent("#quotaAlert"),/残り1回/);
  assert.equal(await page.locator("#quotaBars progress:visible").count(),3);
  assert.ok(await page.locator("#dailyUsage").evaluate(el=>el.scrollWidth<=el.clientWidth));
  await page.locator("#health summary").click();
  await page.locator("#videoHealth").filter({hasText:"帯域制限あり"}).waitFor({timeout:8000});
  const pending=page.waitForEvent("download");
  await page.click("#saveHealth");
  const stream=await (await pending).createReadStream();
  const text=Buffer.concat(await stream.toArray()).toString();
  assert.equal(JSON.parse(text).video.bandwidthLimited,true);
  assert.doesNotMatch(text,/desk|front|coach.test/);
});

test("別の通話を警告し、送信待ちの秒数は同じ利用者が戻った時だけ復旧する",async t=>{
  const open=await browserPages(t);
  const page=await open();
  await page.evaluate(()=>localStorage.setItem("fixtureOwner","alice"));
  await page.reload();
  await page.evaluate(()=>{window.fixture.concurrent=true;});
  await page.click("#start");
  await page.locator("#warn").filter({hasText:"別の通話"}).waitFor();
  await page.evaluate(()=>{
    window.fixture.rejectUsage=true;
    window.fixture.emit({type:"session.usage.updated",usage:{seconds:48}});
    window.fixture.emit({type:"session.closed",usage:{seconds:47}});
  });
  await page.locator("#usageNotice").filter({hasText:"送信待ち"}).waitFor();
  await page.evaluate(()=>localStorage.setItem("fixtureOwner","bob"));
  await page.reload();
  await page.locator("#start:enabled").waitFor();
  assert.equal(await page.evaluate(()=>window.fixture.usage),undefined);
  await page.evaluate(()=>localStorage.setItem("fixtureOwner","alice"));
  await page.reload();
  await page.waitForFunction(()=>window.fixture.usage?.length===1);
  const [record]=await page.evaluate(()=>window.fixture.usage);
  assert.equal(record.seconds,48);
  assert.ok(record.ended && record.replay);
  assert.equal(record.owner,"alice");
  assert.equal(await page.evaluate(()=>Object.keys(localStorage).some(k=>k.startsWith("coach-usage-v1:"))),false);
});

test("料金パネルは予算警告、月別集計、日別CSVを表示し、個人の設定を復元する",async t=>{
  const open=await browserPages(t);
  const page=await open();
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(()=>localStorage.setItem("fixtureOwner","alice"));
  await page.reload();
  await page.click("#costPanel summary");
  await page.locator("#costHeadline").filter({hasText:"$0.140"}).waitFor();
  assert.equal(await page.isVisible("#costScope"),false);
  assert.match(await page.textContent("#costBreakdown"),/内訳不明 0分10秒/);
  await page.fill("#costBudget","0.17");
  await page.press("#costBudget","Tab");
  assert.match(await page.textContent("#budgetAlert"),/80%/);
  await page.fill("#costBudget","0.14");
  await page.press("#costBudget","Tab");
  assert.match(await page.textContent("#budgetAlert"),/100%/);
  await page.selectOption("#costPeriod","months");
  assert.equal(await page.locator("#costChart progress").count(),12);
  await page.selectOption("#costPeriod","2026-12");
  const pending=page.waitForEvent("download");
  await page.click("#costCsv");
  const stream=await (await pending).createReadStream();
  const text=Buffer.concat(await stream.toArray()).toString();
  assert.match(text,/2026-12-21,1,190,60,60,60,10,0.140000/);
  assert.doesNotMatch(text,/alice/);
  assert.ok(await page.locator("#costPanel").evaluate(el=>el.scrollWidth<=el.clientWidth));
  await page.reload();
  await page.locator("#budgetAlert").filter({hasText:"100%"}).waitFor();
});

test("R2 の一覧取得中に進捗を表示し、キーボードで中止して開き直せる",async t=>{
  const page=await (await browserPages(t))(true);
  await page.setViewportSize({width:375,height:812});
  const hold=Promise.withResolvers();
  let retry=false;
  await page.route("**/api/**",async route=>{
    const url=new URL(route.request().url());
    if (url.pathname==="/api/config") return route.fulfill({json:{userId:"alice",store:true,storePrefix:"mine/"}});
    if (url.pathname==="/api/history") {
      if (url.searchParams.get("cursor")) {
        await hold.promise;
        return route.abort().catch(()=>{});
      }
      return route.fulfill({json:{files:[{name:"20261221-102030/diary.md",size:8,etag:"v1"}],cursor:retry?undefined:"next"}});
    }
    if (url.pathname==="/api/history/file") return route.fulfill({body:"# 作業"});
    return route.abort();
  });
  try {
    await page.click("#cloud");
    await page.locator("#listProgress").filter({hasText:"1 ファイル取得済み"}).waitFor();
    assert.equal(await page.evaluate(()=>document.activeElement.id),"cancelList");
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await page.keyboard.press("Enter");
    await page.locator("#notice").filter({hasText:"中止"}).waitFor();
    assert.equal(await page.evaluate(()=>document.activeElement.id),"cloud");
    assert.equal(await page.locator("#list > *").count(),0);
  } finally { hold.resolve(); }
  retry=true;
  await page.keyboard.press("Enter");
  await page.locator("#notice").filter({hasText:"記録を選んで"}).waitFor();
  assert.equal(await page.locator("#list > *").count(),1);
  assert.ok(await page.isHidden("#listBar"));
});

test("作業履歴300件をスマートフォン幅で開き、期間内の本文だけを追加取得してピン留めできる",async t=>{
  const page=await (await browserPages(t))(true);
  await page.setViewportSize({width:390,height:844});
  const files=Array.from({length:300},(_,i)=>({
    name:(i===0?"20260101":"20261221")+"-100"+String(i).padStart(3,"0")+"/transcript.md",size:30,etag:"v1"
  }));
  const projects=files.map((file,i)=>{
    const project="案件"+i;
    return {name:file.name.replace("transcript.md","project.json"),etag:"p"+i,project,
      size:Buffer.byteLength(JSON.stringify({project}))};
  });
  let reads=0,lists=0,legacy=true;
  await page.route("**/api/**",route=>{
    const url=new URL(route.request().url());
    if (url.pathname==="/api/config") return route.fulfill({json:{userId:"alice",store:true,storePrefix:"mine/"}});
    if (url.pathname==="/api/history") {
      lists++;
      assert.equal(url.searchParams.get("projects"),"1");
      const all=files.flatMap((file,i)=>[legacy ? {...projects[i],project:undefined} : projects[i],file]);
      return route.fulfill({json:url.searchParams.get("cursor")
        ? {files:all.slice(500)} : {files:all.slice(0,500),cursor:"more"}});
    }
    if (url.pathname==="/api/history/file") {
      reads++;
      const project=projects.find(entry=>entry.name===url.searchParams.get("name"));
      if(project) return route.fulfill({json:{project:project.project}});
      return route.fulfill({body:url.searchParams.get("name")===files[0].name?"年始の研修":"作業"});
    }
    return route.abort();
  });
  await page.click("#cloud");
  await page.locator("#notice").filter({hasText:"記録を選んで"}).waitFor();
  assert.equal(lists,2);
  assert.equal(reads,330);
  assert.match(await page.textContent("#listStats"),/600 ファイル・\d+ ms.*個別取得 300 回/);
  assert.equal(await page.locator("#filter option").count(),302);
  // 再読み込みでタブ内の本文キャッシュを空にし、同じ件数を新形式でも測る。
  await page.reload();
  legacy=false;
  reads=lists=0;
  await page.click("#cloud");
  await page.locator("#notice").filter({hasText:"記録を選んで"}).waitFor();
  assert.equal(lists,2);
  assert.equal(reads,30);
  assert.match(await page.textContent("#listStats"),/600 ファイル・\d+ ms.*個別取得 0 回/);
  assert.equal(await page.locator("#filter option").count(),302);
  assert.equal(await page.locator("#list button").count(),30);
  await page.fill("#keyword","研修");
  await page.locator("#searchAll:visible").waitFor();
  assert.equal(reads,30);
  await page.fill("#toDate","2026-01-01");
  await page.locator("#detail summary").filter({hasText:"文字起こし"}).click();
  await page.locator("#transcript").filter({hasText:"年始の研修"}).waitFor();
  assert.equal(reads,31);
  await page.click("#pin");
  await page.click("#clearFilters");
  assert.match(await page.locator("#list button").first().textContent(),/★.*2026\/01\/01/);
  await page.click("#more");
  await page.locator("#pageInfo").filter({hasText:"2 / 10"}).waitFor();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
});

test("通話前の機器確認は音声と映像を送信・録画せず、停止と通話開始で解放する",async t=>{
  const page=await cameraPage(t,"browser",false);
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(()=>{
    const get=navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.getUserMedia=async options=>{
      const stream=await get(options);
      if(options.audio) fixture.testTrack=stream.getAudioTracks()[0];
      return stream;
    };
  });
  await page.click("#testMic");
  await page.locator("#testMessage").filter({hasText:"入力を確認"}).waitFor();
  await page.click("#testMic");
  assert.equal(await page.evaluate(()=>fixture.testTrack.readyState),"ended");
  await page.click("#testCamera");
  await page.selectOption("#cameraDevice","desk");
  await page.click("#cameraCheck");
  await page.locator("#cameraStatus").filter({hasText:"取得映像"}).waitFor();
  assert.equal(await page.isVisible("#cameraSend"),false);
  assert.equal(await page.isVisible("#cameraStop"),false);
  await page.click("#cameraCancel");
  assert.ok(await page.evaluate(()=>fixture.tracks[0].readyState==="ended" && !fixture.connection && !fixture.recorded.length));
  await page.click("#testMic");
  await page.locator("#testLevel").waitFor();
  await page.evaluate(()=>{fixture.before=fixture.testTrack;});
  await page.click("#start");
  await page.waitForFunction(()=>fixture.recorded.length===1);
  assert.ok(await page.evaluate(()=>fixture.before.readyState==="ended" && fixture.mic.readyState==="live"));
  await page.locator("#sentVideo").filter({hasText:"320 × 180 ・ 4.5 fps"}).waitFor();
  await page.locator("#recordEstimate").filter({hasText:"次の10分"}).waitFor();
  await page.click("#camera");
  assert.equal(await page.isVisible("#cameraSend"),true);
  await page.click("#cameraCancel");
  await page.evaluate(()=>{
    fixture.lastDisplay.getSettings=()=>({displaySurface:"monitor"});
    window.dispatchEvent(new Event("pageshow"));
  });
  await page.waitForFunction(()=>fixture.lastDisplay.readyState==="ended" && !fixture.sentTrack);
  assert.equal(await page.isVisible("#sentVideo"),false);
});

test("作業履歴の引き継ぎは確認後の一度だけ送信し、目印は文字起こしに残る",async t=>{
  const page=await (await browserPages(t))(true);
  await page.evaluate(()=>localStorage.setItem("fixtureOwner","alice"));
  await page.route("**/api/**",route=>{
    const url=new URL(route.request().url());
    if (url.pathname==="/api/config") return route.fulfill({json:{userId:"alice",store:true,storePrefix:"mine/"}});
    if (url.pathname==="/api/history") return route.fulfill({json:{files:[{name:"20261220-100000/diary.md",size:32,etag:"v1"}]}});
    if (url.pathname==="/api/history/file") return route.fulfill({body:"引き継ぎ前のメモ"});
    return route.abort();
  });
  await page.click("#cloud");
  await page.click("#handoff");
  await page.locator("#handoffText").waitFor();
  assert.match(await page.inputValue("#handoffText"),/引き継ぎ前のメモ/);
  assert.equal(await page.isChecked("#useHandoff"),false);
  assert.equal(await page.evaluate(()=>sessionStorage.getItem("coach-handoff-v1")),null);
  await page.fill("#handoffText","続きを確認");
  await page.check("#useHandoff");
  await page.uncheck("#shareFirst");
  await page.click("#start");
  await page.click("#bookmark");
  assert.deepEqual(await page.evaluate(()=>fixture.sessionPosted.handoff),{owner:"alice",text:"続きを確認"});
  assert.equal(await page.isVisible("#handoffPanel"),false);
  assert.match(await page.textContent("#transcript"),/★ 目印 1/);
  await page.evaluate(()=>fixture.emit({type:"session.closed"}));
  await page.click("#again");
  await page.click("#start");
  await page.locator("#bookmark:enabled").waitFor();
  assert.equal(await page.evaluate(()=>fixture.sessionPosted.handoff),undefined);
  assert.equal(await page.locator("#bookmarks button").count(),0);
});

test("録画を分割してバックアップし、相違する既存ファイルを残して不足だけ復元する",async t=>{
  const page=await (await browserPages(t))(true);
  page.on("dialog",dialog=>dialog.accept());
  const result=await page.evaluate(async()=>{
    const root=await navigator.storage.getDirectory();
    const name="20261220-121212";
    const src=await root.getDirectoryHandle("src",{create:true});
    const source=await src.getDirectoryHandle(name,{create:true});
    const dest=await root.getDirectoryHandle("dest",{create:true});
    const out=await root.getDirectoryHandle("out",{create:true});
    const put=async(dir,key,data)=>{
      const writer=await (await dir.getFileHandle(key,{create:true})).createWritable();
      await writer.write(data);
      await writer.close();
    };
    const bytes=new Uint8Array(8*1024*1024+1);
    bytes[bytes.length-1]=87;
    await put(source,"recording-01.webm",bytes);
    await put(source,"diary.md","元の本文");
    const existing=await dest.getDirectoryHandle(name,{create:true});
    await put(existing,"diary.md","編集済み");
    const picks=[src,out];
    window.showDirectoryPicker=async()=>picks.shift();
    const click=id=>document.getElementById(id).onclick();
    const status=()=>document.getElementById("backupState").textContent;
    await click("local");
    const digest=crypto.subtle.digest.bind(crypto.subtle);
    let blocks=0;
    crypto.subtle.digest=async (algorithm,data)=>{
      if(data.byteLength===8*1024*1024 && ++blocks===1) click("stopBackup");
      return digest(algorithm,data);
    };
    await click("backupAll");
    const stopped=status();
    const [backup]=await Array.fromAsync(out.values());
    if (!backup) throw new Error(stopped);
    const incomplete=await Array.fromAsync(backup.keys());
    document.getElementById("resumeBackup").checked=true;
    const copied=await backup.getDirectoryHandle(name);
    await put(copied,"diary.md","別の本文");
    picks.push(backup);
    await click("backupAll");
    const conflict=status();
    const untouched=await (await (await copied.getFileHandle("diary.md")).getFile()).text();
    await put(copied,"diary.md","元の本文");
    picks.push(backup);
    await click("backupAll");
    const saved=status();
    picks.push(backup,dest);
    await click("restoreBackup");
    const restored=status();
    const video=await (await existing.getFileHandle("recording-01.webm")).getFile();
    const text=await (await existing.getFileHandle("diary.md")).getFile();
    const tampered=await backup.getDirectoryHandle(name);
    await put(tampered,"diary.md","別の本文");
    picks.push(backup,dest);
    await click("restoreBackup");
    return {saved,stopped,incomplete,conflict,untouched,restored,changed:status(),last:new Uint8Array(await video.slice(-1).arrayBuffer())[0],text:await text.text()};
  });
  assert.match(result.stopped,/中止しました/);
  assert.match(result.conflict,/変更されています/);
  assert.equal(result.untouched,"別の本文");
  assert.ok(result.incomplete.includes("coach-plan.json"));
  assert.ok(!result.incomplete.includes("coach-backup.json"));
  assert.match(result.saved,/2 ファイル/);
  assert.match(result.restored,/1 件復元.*相違 1/);
  assert.match(result.changed,/変更されています/);
  assert.equal(result.last,87);
  assert.equal(result.text,"編集済み");
});

test("分割日記の通信失敗後に履歴から再開し完成済みの会話を再送しない",async t=>{
  const page=await (await browserPages(t))();
  page.on("dialog",d=>d.accept());
  await page.evaluate(()=>localStorage.setItem("fixtureOwner","alice"));
  await page.reload();
  await page.uncheck("#shareFirst");
  await page.click("#start");
  await page.locator("#bookmark:enabled").waitFor();
  await page.evaluate(()=>{
    fixture.diaryReplies=[{diary:"完成した前半"},{error:"失敗"}];
    fixture.emit({type:"session.input_transcript.delta",delta:"前半"+"あ".repeat(26000)+"末尾",start_ms:0,end_ms:1});
    fixture.emit({type:"session.closed"});
  });
  await page.check("#keepDiary");
  await page.click("#makeDiary");
  await page.waitForFunction(()=>document.getElementById("diaryProgress").textContent.includes("保持中"));
  let posted;
  await page.route("**/api/**",route=>{
    const req=route.request();
    const path=new URL(req.url()).pathname;
    if (path==="/api/config") return route.fulfill({json:{userId:"alice"}});
    if (path==="/api/limits") return route.fulfill({json:{enabled:false}});
    if (path==="/api/diary") { posted=req.postData(); return route.fulfill({json:{diary:"完成した後半"}}); }
    return route.abort();
  });
  await page.goto(origin+"/history.html");
  const text=await page.evaluate(async()=>{
    const click=id=>document.getElementById(id).onclick();
    await click("workLoad");
    await click("workResume");
    return document.getElementById("workText").value;
  });
  assert.match(text,/完成した前半.*完成した後半/s);
  assert.match(posted,/末尾/);
  assert.doesNotMatch(posted,/前半/);
});

test("R2とPCの照合で同サイズの相違を残し、片方にない分だけ双方向に補完する",async t=>{
  const page=await (await browserPages(t))(true);
  page.on("dialog",d=>d.accept());
  const folder="20261220-232300",uploads=[];
  const files={"diary.md":"aaaa","transcript.md":"text"};
  await page.route("**/api/**",route=>{
    const req=route.request();
    const url=new URL(req.url());
    const name=url.searchParams.get("name")?.split("/").pop();
    if(url.pathname==="/api/config") return route.fulfill({json:{userId:"a",store:true,storePrefix:"abc/"}});
    if(url.pathname==="/api/history") return route.fulfill({json:{files:Object.keys(files).map(f=>({name:folder+"/"+f,etag:"v1",size:4}))}});
    if(url.pathname==="/api/history/file") {
      const range=req.headers().range;
      return route.fulfill({status:range?206:200,headers:{"X-File-Version":"v1",...(range?{"Content-Range":"bytes 0-3/4"}:{})},body:files[name]});
    }
    if(url.pathname==="/api/store/put") {
      uploads.push([name,req.headers()["x-file-version"],req.postData()]);
      return route.fulfill({json:{key:"abc/"+folder+"/"+name,ok:true,size:4}});
    }
    return route.abort();
  });
  const result=await page.evaluate(async folder=>{
    const root=await navigator.storage.getDirectory();
    const dir=await root.getDirectoryHandle(folder,{create:true});
    for(const [name,body] of [["manual.md","more"],["diary.md","bbbb"]]) {
      const w=await (await dir.getFileHandle(name,{create:true})).createWritable();
      await w.write(body);
      await w.close();
    }
    window.showDirectoryPicker=async()=>root;
    await document.getElementById("cloud").onclick();
    await document.getElementById("compareFiles").onclick();
    const get=async name=>(await (await dir.getFileHandle(name)).getFile()).text();
    return [document.getElementById("backupState").textContent,await get("diary.md"),await get("transcript.md")];
  },folder);
  assert.match(result[0],/2 件補完/);
  assert.deepEqual(result.slice(1),["bbbb","text"]);
  assert.deepEqual(uploads,[["manual.md","new","more"]]);
});

test("表示設定を履歴と共有し、入力中のキー操作とダイアログ内の誤操作を防ぐ",async t=>{
  const open=await browserPages(t);
  const p=await open();
  await p.setViewportSize({width:320,height:720});
  await p.click("#appearance");
  await p.selectOption("#theme","dark");
  await p.selectOption("#scale","larger");
  await p.keyboard.press("Escape");
  assert.equal(await p.evaluate(()=>document.activeElement.id),"appearance");
  await p.keyboard.press("Alt+Shift+s");
  assert.equal(await p.evaluate(()=>document.activeElement.id),"settings");
  await p.focus("#project");
  await p.keyboard.press("Alt+Shift+t");
  assert.equal(await p.evaluate(()=>document.activeElement.id),"project");
  await p.uncheck("#shareFirst");
  await p.click("#start");
  await p.locator("#bookmark:enabled").waitFor();
  await p.keyboard.press("Alt+Shift+m");
  assert.equal(await p.getAttribute("#mute","aria-pressed"),"true");
  await p.keyboard.press("Alt+Shift+b");
  assert.equal(await p.locator("#bookmarks button").count(),1);
  const history=await open(true);
  await history.setViewportSize({width:320,height:720});
  assert.equal(await history.evaluate(()=>document.documentElement.dataset.theme),"dark");
  assert.equal(await history.evaluate(()=>getComputedStyle(document.documentElement).fontSize),"20px");
  await history.click("#historyTools [data-jump=libraryPanel]");
  assert.equal(await history.evaluate(()=>document.activeElement.closest("details")?.id),"libraryPanel");
  for(const page of [p,history]) assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
});
test("手順書の編集とプレビューを切り替え、記録変更時は前の本文を残さない",async t=>{
  const p=await (await browserPages(t))(true);
  await p.route("**/api/**",route=>{
    const url=new URL(route.request().url());
    if (url.pathname==="/api/config") return route.fulfill({json:{userId:"alice",store:true,storePrefix:"mine/"}});
    if (url.pathname==="/api/history") return route.fulfill({json:{files:[1,2].map(i=>({name:"20261220-10000"+i+"/manual.md",size:32,etag:"v1"}))}});
    if (url.pathname==="/api/history/file") return route.fulfill({body:"# 本文"+url.searchParams.get("name").slice(14,15)});
    return route.abort();
  });
  await p.click("#cloud");
  await p.fill("#manual","# 編集\n- [ ] 確認");
  await p.click('[aria-controls="manualFormatted"]');
  assert.equal(await p.textContent("#manualFormatted h3"),"編集");
  assert.ok(await p.isHidden("#manual"));
  await p.locator("#list button").last().click();
  assert.equal(await p.textContent("#manualFormatted h3"),"本文1");
  await p.locator("#list button").first().click();
  await p.click('button[aria-controls="manual"]');
  assert.equal(await p.inputValue("#manual"),"# 編集\n- [ ] 確認");
});

test("管理・ログイン確認画面でも配色と文字サイズを維持し、表をキー操作で参照できる",async t=>{
  const p=await (await browserPages(t))();
  await p.evaluate(()=>{
    localStorage.setItem("coach-ui-theme","light");
    localStorage.setItem("coach-ui-scale","larger");
  });
  await p.emulateMedia({colorScheme:"dark",reducedMotion:"reduce"});
  await p.setViewportSize({width:320,height:720});
  await p.route("**/api/admin/summary**",route=>route.fulfill({json:{
      db:true,d1Required:false,limits:{day:"2026-12-21",scope:"user",usedSeconds:94,usedSessions:2,usedAI:3,maxMinutes:60,maxSessions:20,maxAI:30},
      days:[{day:"2026-12-21",sessions:2,ai:3,seconds:94}],sessions:[]
  }}));
  for(const name of ["admin","signed-in"]) {
    await p.goto(origin+"/"+name+".html");
    assert.equal(await p.evaluate(()=>getComputedStyle(document.documentElement).colorScheme),"light");
    assert.equal(await p.evaluate(()=>getComputedStyle(document.documentElement).fontSize),"20px");
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    if(name==="admin") {
      assert.equal(await p.locator("#today strong").count(),3);
      assert.match(await p.textContent("#today"),/1 分 34 秒/);
      assert.match(await p.textContent("#limitNotice"),/REQUIRE_D1/);
      const region=p.getByRole("region",{name:"日ごとの利用状況"});
      await region.focus();
      assert.ok(await region.evaluate(el=>document.activeElement===el && el.scrollWidth>el.clientWidth));
    }
  }
});

test("開始前の設定確認と発言の検索・追従再開で本文を変えない",async t=>{
  const page=await (await browserPages(t))();
  assert.equal(await page.textContent("#startSource"),"開始時に選択");
  await page.click("#startOverview [data-jump=shareFirst]");
  assert.equal(await page.evaluate(()=>document.activeElement.id),"shareFirst");
  await page.uncheck("#shareFirst");
  assert.equal(await page.textContent("#startSource"),"音声のみ");
  await page.click("#start");
  await page.locator("#bookmark:enabled").waitFor();
  assert.equal(await page.isVisible("#startOverview"),false);
  await page.evaluate(()=>{
    for(let i=0;i<22;i++) fixture.emit({type:"session.input_transcript.delta",delta:(i%10===0?"見積":"相談")+i,start_ms:i*3000,end_ms:i*3000+20});
  });
  const text=await page.textContent("#transcript");
  await page.fill("#speechQuery","１０　見積");
  assert.equal(await page.textContent("#speechCount"),"1 / 1");
  await page.fill("#speechQuery","見積");
  assert.equal(await page.textContent("#speechCount"),"1 / 3");
  await page.press("#speechQuery","Enter");
  assert.match(await page.textContent(".speechMatch"),/見積10/);
  await page.press("#speechQuery","Shift+Enter");
  assert.match(await page.textContent(".speechMatch"),/見積0/);
  assert.equal(await page.textContent("#transcript"),text);
  await page.evaluate(()=>fixture.emit({type:"session.input_transcript.delta",delta:"見積追加",start_ms:80000,end_ms:80010}));
  await page.waitForFunction(()=>document.getElementById("speechCount").textContent==="1 / 4");
  assert.ok(await page.locator("#transcript").evaluate(el=>el.scrollTop<50));
  await page.click("#latestSpeech");
  assert.equal(await page.inputValue("#speechQuery"),"");
  assert.ok(await page.locator("#transcript").evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop<2));
});

test("D1 任意と必須を区別し、必須時は映像の取得前に開始を止める",async t=>{
  const page=await (await browserPages(t))();
  await page.locator("#start:enabled").waitFor();
  assert.ok(await page.isHidden("#limitNotice"));
  assert.equal(await page.textContent("#limitNotice"),"");
  await page.evaluate(()=>localStorage.setItem("fixtureD1","required"));
  await page.reload();
  await page.locator("#limitNotice").filter({hasText:"必須"}).waitFor();
  assert.ok(await page.isDisabled("#start"));
  assert.equal(await page.evaluate(()=>fixture.sessionPosted),undefined);
});

test("静止した共有画面ではカメラの小窓だけを更新し、定期的に背景も描き直す",async t=>{
  const page=await cameraPage(t);
  await page.evaluate(()=>{
    HTMLVideoElement.prototype.getVideoPlaybackQuality=function(){
      const camera=this.srcObject?.getVideoTracks()[0]===fixture.tracks[0];
      return {totalVideoFrames:camera ? ++fixture.counter : 1};
    };
    fixture.counter=1;
  });
  await addOverlay(page);
  await page.evaluate(()=>{
    const canvas=fixture.sentTrack.canvas, ctx=canvas.getContext("2d");
    const draw=ctx.drawImage;
    fixture.sizes=[];
    ctx.drawImage=function(source,x,y,w,h) {
      fixture.sizes.push(w>canvas.width/2?"背景":"小窓");
      return draw.call(this,source,x,y,w,h);
    };
  });
  await page.waitForFunction(()=>fixture.sizes.filter(s=>s==="背景").length>=2);
  const sizes=await page.evaluate(()=>fixture.sizes);
  assert.ok(sizes.filter(s=>s==="小窓").length>sizes.filter(s=>s==="背景").length,sizes.join(","));
  await page.locator("#emergencyStop").click();
});

test("Access 失効時は入力を解放し、元の本人が操作したときだけ音声と発言履歴を再開する",async t=>{
  const page=await (await browserPages(t))();
  await page.evaluate(()=>localStorage.setItem("fixtureOwner","alice"));
  await page.reload();
  await page.click("#start");
  await page.waitForFunction(()=>fixture.sentTrack?.readyState==="live");
  await page.evaluate(()=>{
    fixture.emit({type:"session.input_transcript.delta",delta:"引き継ぐ発言",start_ms:0,end_ms:100});
    fixture.originalMic=fixture.mic;
    fixture.originalScreen=fixture.sentTrack;
    fixture.attempts=0;
    const original=window.fetch;
    window.fetch=(path,init)=>{
      if(path==="/api/session" && ++fixture.attempts===1)
        return Response.json({error:"再認証"},{status:401,headers:{"X-Access-Login":"required"}});
      return original(path,init);
    };
  });
  await dropConnection(page);
  await page.locator("#accessRecovery").waitFor();
  assert.equal(await page.textContent("#liveSource"),"再ログイン待ち");
  assert.equal(await page.textContent("#videoStatus"),"");
  assert.ok(await page.isHidden("#previewFrame"));
  assert.ok(await page.evaluate(()=>[fixture.originalMic,fixture.originalScreen,fixture.mic].every(track=>track.readyState==="ended")));
  await page.evaluate(()=>localStorage.setItem("fixtureOwner","bob"));
  await page.click("#resumeAccess");
  await page.locator("#accessMessage").filter({hasText:"元の利用者"}).waitFor();
  assert.equal(await page.evaluate(()=>fixture.attempts),1);
  await page.evaluate(()=>{
    localStorage.setItem("fixtureOwner","alice");
    window.dispatchEvent(new Event("focus"));
  });
  assert.ok(await page.isVisible("#accessRecovery"));
  await page.click("#resumeAccess");
  await page.locator("#bookmark:enabled").waitFor();
  const state=await page.evaluate(()=>[fixture.sessionPosted.owner,fixture.sessionPosted.history,fixture.attempts,fixture.mic.readyState,fixture.sentTrack?.readyState]);
  assert.equal(state[0],"alice");
  assert.equal(state[1][0].text,"引き継ぐ発言");
  assert.deepEqual(state.slice(2,4),[2,"live"]);
  assert.notEqual(state[4],"live");
  assert.ok(await page.isHidden("#emergencyStop"));
  await page.click("#stop");
  await page.evaluate(()=>fixture.emit({type:"session.closed"}));
});

test("映像の推移は診断欄を閉じていても再接続を越えて残り、新しい会話で消える",async t=>{
  const page=await (await browserPages(t))();
  await page.uncheck("#autoRec");
  await page.click("#start");
  await page.waitForFunction(()=>fixture.samples>0);
  await dropConnection(page);
  await page.locator("#liveSource").filter({hasText:"ブラウザータブ共有中"}).waitFor();
  const count=await page.evaluate(()=>fixture.samples);
  await page.waitForFunction(n=>fixture.samples>n,count);
  await page.click("#stop");
  await page.evaluate(()=>fixture.emit({type:"session.closed"}));
  await page.waitForFunction(()=>document.body.dataset.phase==="done");
  await page.click("#health summary");
  await page.locator("#videoTrend").waitFor();
  const path=await page.getAttribute("#trendPath","d");
  assert.ok(path.match(/M/g).length>=2);
  await page.uncheck("#shareFirst");
  await page.click("#start");
  await page.locator("#liveSource").filter({hasText:"音声のみ"}).waitFor();
  assert.ok(await page.locator("#videoTrend").evaluate(el=>el.hidden));
  assert.equal(await page.getAttribute("#trendPath","d"),"");
});

test("映像統計の応答待ちを表示し、遅れた応答を捨てて録画を継続したまま測定を再開する",async t=>{
  const page=await cameraPage(t,"browser",false);
  await page.evaluate(()=>{fixture.holdStats=[];});
  await page.click("#start");
  await page.click("#health summary");
  await page.locator("#videoHealth").filter({hasText:"映像統計の応答待ち"}).waitFor({timeout:14000});
  await page.waitForFunction(()=>fixture.holdStats.length===2);
  const pending=page.waitForEvent("download");
  await page.click("#saveHealth");
  const stream=await (await pending).createReadStream();
  const data=JSON.parse(Buffer.concat(await stream.toArray()).toString());
  assert.equal(data.videoWait,"stats");
  assert.equal(data.video,null);
  assert.deepEqual(data.videoTrend,[]);
  await page.evaluate(()=>{
    const pending=fixture.holdStats;
    fixture.holdStats=null;
    pending.forEach(resolve=>resolve());
  });
  await page.locator("#videoHealth").filter({hasText:"4.5 fps"}).waitFor();
  assert.doesNotMatch(await page.textContent("#sendQuality"),/応答待ち/);
  assert.ok(await page.evaluate(()=>fixture.recorded.length===1 && fixture.sentTrack===fixture.recorded[0] &&
    fixture.sentTrack.readyState==="live"));
});

test("Chrome の接続側から対象の映像だけを指定して実際の送信統計を取得する",async t=>{
  const page=await (await browserPages(t))(true);
  const stats=await page.evaluate(async()=>{
    const {createVideoQuality}=await import("/video-quality.mjs");
    const canvas=document.createElement("canvas");
    canvas.width=320;
    canvas.height=180;
    const ctx=canvas.getContext("2d");
    const [track]=canvas.captureStream(10).getVideoTracks();
    const a=new RTCPeerConnection({iceServers:[]}),b=new RTCPeerConnection({iceServers:[]});
    const controller=createVideoQuality(()=>{});
    try {
      const sender=a.addTrack(track);
      async function negotiate(from,to,description) {
        await from.setLocalDescription(description);
        if (from.iceGatheringState!=="complete") await new Promise(resolve=>{
          from.onicegatheringstatechange=()=>{if(from.iceGatheringState==="complete") resolve();};
          setTimeout(resolve,2500);
        });
        await to.setRemoteDescription(from.localDescription);
      }
      await negotiate(a,b,await a.createOffer());
      await negotiate(b,a,await b.createAnswer());
      const source={track:sender.track,getParameters:()=>sender.getParameters(),setParameters:p=>sender.setParameters(p)};
      await controller.configure(source,"screen","normal",false,{peer:a,track});
      let value;
      for(let n=1;n<=40;n++){
        ctx.fillStyle=n%2?"green":"blue";
        ctx.fillRect(0,0,320,180);
        await new Promise(resolve=>setTimeout(resolve,100));
        if(n%5) continue;
        await controller.sample(n*1000,true);
        value=controller.snapshot(n*1000);
        if(value?.width) break;
      }
      return value;
    } finally {controller.stop();track.stop();a.close();b.close();}
  });
  assert.equal(stats?.viaPeer,true);
  assert.equal(stats.width,320);
  assert.equal(stats.height,180);
});

test("送信側の統計が止まっても同じ録画を続け、接続側で測定して通常経路に戻る",async t=>{
  const page=await cameraPage(t,"browser",false);
  await page.evaluate(()=>{
    fixture.holdStats=[];
    RTCPeerConnection.prototype.getStats=async function(track) {
      if(!track || track!==fixture.sentTrack) throw new Error("対象が異なります");
      return new Map([["out",{id:"out",type:"outbound-rtp",kind:"video",framesPerSecond:2,
        timestamp:4500,qualityLimitationReason:"none"}]]);
    };
  });
  await page.click("#start");
  await page.click("#health summary");
  await page.locator("#videoHealth").filter({hasText:"接続側から測定"}).waitFor({timeout:14000});
  assert.match(await page.textContent("#videoHealth"),/2 fps/);
  assert.equal(await page.evaluate(()=>fixture.holdStats.length),1);
  const pending=page.waitForEvent("download");
  await page.click("#saveHealth");
  const stream=await (await pending).createReadStream();
  const data=JSON.parse(Buffer.concat(await stream.toArray()).toString());
  assert.ok(data.videoTrend.some(row=>row.viaPeer && row.fps===2));
  await page.evaluate(()=>{
    const [release]=fixture.holdStats;
    fixture.holdStats=null;
    release();
  });
  await page.locator("#videoHealth").filter({hasText:"4.5 fps"}).waitFor();
  assert.doesNotMatch(await page.textContent("#videoHealth"),/接続側から測定/);
  assert.ok(await page.evaluate(()=>fixture.recorded.length===1 && fixture.recorded[0]===fixture.sentTrack &&
    fixture.sentTrack.readyState==="live"));
});

test("管理画面の応答待ちとログイン切れから期間を保って再試行できる",async t=>{
  const page=await (await browserPages(t))();
  await page.addInitScript(()=>{
    const schedule=window.setTimeout.bind(window);
    window.setTimeout=(fn,ms,...args)=>schedule(fn,ms===15000?300:ms,...args);
  });
  let calls=0;
  await page.route("**/api/admin/summary**",async route=>{
    calls++;
    if(calls===1) return;
    if(calls===2) return route.fulfill({contentType:"text/html",body:"login"});
    await route.fulfill({json:{db:false}});
  });
  await page.goto(origin+"/admin.html");
  await page.getByText(/15秒以内/).waitFor();
  await page.selectOption("#days","30");
  await page.click("#load");
  await page.locator("#login:visible").waitFor();
  assert.equal(await page.textContent("#load"),"再試行");
  await page.click("#load");
  await page.getByText(/記録はありません/).waitFor();
  assert.equal(await page.inputValue("#days"),"30");
  assert.equal(await page.isVisible("#login"),false);
});

test("PC だけに録画中にタブを閉じても本人が断片を回収できる",async t=>{
  const open=await browserPages(t);
  const page=await open();
  await page.evaluate(()=>localStorage.setItem("fixtureOwner","alice"));
  await page.reload();
  await page.locator("#start:enabled").waitFor();
  await page.evaluate(()=>{
    window.showDirectoryPicker=()=>navigator.storage.getDirectory();
    // タブを閉じる際に録画が停止しても、フォルダの確定は返らない状況を再現。
    FileSystemWritableFileStream.prototype.close=()=>new Promise(()=>{});
  });
  await page.click("#storageSettings summary");
  await page.uncheck("#saveR2");
  await page.click("#pickFolder");
  await page.check("#keepLocalRecording");
  await page.waitForFunction(()=>/保護されています|許可されません/.test(document.querySelector("#persistStatus").textContent));
  await page.click("#start");
  await page.waitForFunction(()=>document.querySelector("#recordTime").classList.contains("recording"));
  await page.waitForFunction(()=>document.querySelector("#localCopyStatus").textContent.includes("端末に途中保存"),null,{timeout:20000});
  await page.close();
  const next=await open();
  const row=next.locator('#rescueList [data-kind="partial"]');
  await row.waitFor();
  assert.match(await row.textContent(),/PC用/);
  assert.equal(await row.locator("input").count(),0);
  assert.doesNotMatch(await row.textContent(),/再送信/);
  const pending=next.waitForEvent("download");
  await row.getByRole("button",{name:"ダウンロード"}).click();
  const stream=await (await pending).createReadStream();
  assert.ok(Buffer.concat(await stream.toArray()).length>0);
});

test("開始前の機器確認・共有と録画の切替・拡大文字での折り返し",async t=>{
  const open=await browserPages(t);
  const page=await open();
  await page.evaluate(()=>{
    localStorage.setItem("tabCoachSettings.v1","null");
    localStorage.setItem("coach-ui-scale","larger");
    localStorage.setItem("coach-ui-theme","dark");
  });
  await page.reload();
  await page.locator("#start:enabled").waitFor();
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.isVisible("#previewSizes"),false);
  await page.click("#quick-shareFirst");
  assert.equal(await page.isChecked("#shareFirst"),false);
  assert.equal(await page.textContent("#startSource"),"音声のみ");
  await page.focus("#quick-autoRec");
  await page.keyboard.press("Space");
  assert.equal(await page.isChecked("#autoRec"),false);
  await page.click("#checkDevices");
  assert.equal(await page.evaluate(()=>document.activeElement.id),"micDevice");
  await page.click("#backToStart");
  assert.equal(await page.evaluate(()=>document.activeElement.id),"start");
  await page.reload();
  await page.locator("#start:enabled").waitFor();
  assert.equal(await page.getAttribute("#quick-autoRec","aria-checked"),"false");
  await page.check("#autoRec");
  assert.equal(await page.getAttribute("#quick-autoRec","aria-checked"),"true");
  await page.click("#startOverview [data-jump=storageSettings]");
  await page.check("#saveLocal");
  await page.uncheck("#saveR2");
  assert.ok(await page.isVisible("#pcCopyOption"));
  assert.ok(await page.isHidden("#r2CopyOption"));
  await page.check("#saveR2");
  assert.ok(await page.isHidden("#pcCopyOption"));
  assert.ok(await page.isVisible("#r2CopyOption"));
  const history=await open(true);
  assert.ok(await history.isDisabled("#ask"));
  assert.ok(await history.isDisabled("#makeReport"));
  for(const p of [page,history]) for(const width of [320,390,768,1024,1280]) {
    await p.setViewportSize({width,height:800});
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),p.url()+" "+width);
  }
});
