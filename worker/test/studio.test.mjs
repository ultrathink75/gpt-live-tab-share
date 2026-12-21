import test from "node:test";
import assert from "node:assert/strict";
import { openPage, sleep } from "./fake-browser.mjs";

test("共有範囲が不明なら送信・録画しない",async () => {
  for (const surface of ["unknown",undefined]) {
    const p = await openPage({rec:true});
    p.st.displaySurface = surface;
    await p.start();
    const request = p.st.displayRequests[0];
    assert.equal(request.video.displaySurface,"browser");
    assert.equal(request.monitorTypeSurfaces,"include");
    assert.equal(request.audio,false);
    assert.equal(request.systemAudio,"exclude");
    assert.equal(p.st.screenTracks[0].readyState,"ended");
    assert.equal(p.st.sentTracks.filter(Boolean).length,0);
    assert.equal(p.st.recorders.length,0);
    assert.ok(!p.$("preview").srcObject);
    assert.equal(p.$("liveSource").textContent,"音声のみ");
    await p.finish();
  }
});
test("開始時に画面全体を明示しても確認を取り消せば音声だけで開始する",async () => {
  const p = await openPage({rec:true});
  p.st.displaySurface = "monitor";
  let warning;
  p.window.confirm = msg => {warning=msg;return false;};
  await p.start();
  assert.match(warning,/OpenAI[\s\S]*録画/);
  assert.equal(p.st.screenTracks[0].readyState,"ended");
  assert.equal(p.st.recorders.length,0);
  assert.equal(p.st.sentTracks.filter(Boolean).length,0);
  assert.equal(p.$("liveSource").textContent,"音声のみ");
  await p.finish();
});
test("画面全体の送信は毎回確認し、再選択を断っても元の共有を維持する",async () => {
  const p = await openPage({rec:true});
  p.st.displaySurface = "monitor";
  p.$("focus").dispatchEvent(new p.window.Event("input"));
  assert.doesNotMatch(p.window.localStorage.getItem("tabCoachSettings.v1"),/shareTarget|monitor/);
  p.window.confirm = () => true;
  await p.start();
  assert.equal(p.st.displayRequests[0].video.displaySurface,"browser");
  assert.equal(p.st.displayRequests[0].monitorTypeSurfaces,"include");
  assert.equal(p.$("liveSource").textContent,"画面全体共有中");
  assert.equal(p.st.recorders.length,1);
  p.window.confirm = () => false;
  await p.$("screen").onclick();
  assert.equal(p.st.displayRequests[1].monitorTypeSurfaces,"include");
  assert.equal(p.st.screenTracks[1].readyState,"ended");
  assert.equal(p.st.screenTracks[0].readyState,"live");
  assert.equal(p.st.sentTracks.length,1);
  await p.finish();
  assert.equal(p.st.screenTracks[0].readyState,"ended");
});
test("選択を取り消した後も同じ操作でウィンドウを共有できる",async () => {
  const p = await openPage();
  p.st.cancelPicker = true;
  await p.start();
  p.st.cancelPicker = false;
  p.st.displaySurface = "window";
  await p.$("screen").onclick();
  assert.equal(p.st.displayRequests[1].monitorTypeSurfaces,"include");
  assert.equal(p.st.displayRequests[1].video.displaySurface,"browser");
  assert.equal(p.$("liveSource").textContent,"ウィンドウ共有中");
  await p.finish();
});

test("保存先の設定を直接開ける", async () => {
  const { $ } = await openPage({ folder: true });
  assert.equal($("storageSettings").open, false);
  $("openStorage").click();
  assert.equal($("storageSettings").open, true);
  assert.match($("storageLabel").textContent, /PC/);
});

test("画面共有の有無と通話状態に応じて案内が変わる", async () => {
  const p = await openPage();
  const { $ } = p;
  $("shareFirst").checked = false;
  $("shareFirst").dispatchEvent(new p.window.Event("change"));
  assert.match($("welcome").textContent, /声でコーチ/);
  await p.start();
  assert.match($("guide").textContent, /画面を共有/);
  assert.equal($("stop").disabled, false);
  await p.finish();
  assert.match($("welcome").textContent, /声でコーチ/);
});

test("保存先がないときだけ、はじめるのそばで知らせ、そこから設定を開ける", async () => {
  const none = await openPage({ r2: false }), folder = await openPage({ folder: true });
  const { $ } = none;
  $("saveR2").dispatchEvent(new none.window.Event("change"));
  assert.ok($("dock").contains($("storageAlert")));
  assert.equal($("storageAlert").classList.contains("hidden"), false);
  assert.match($("saveHint").textContent, /保存先が選ばれていません/);
  $("chooseStorage").click();
  assert.equal($("storageSettings").open, true);
  assert.equal(folder.$("storageAlert").classList.contains("hidden"), true);
});

test("料金の目安は映像と声だけで分けて数え、つなぎ直しても続き、新しい会話で 0 に戻る", async () => {
  const p = await openPage();
  const { $ } = p, dollars = () => Number($("cost").textContent.match(/\$([\d.]+)/)[1]);
  for (const id of ["timer", "warnAt", "idleEnd", "autoVideoOff"]) $(id).value = "0";
  assert.match($("cost").textContent, /0\.05〜0\.07/);
  await p.start();
  assert.equal(dollars(), 0);
  const minutes = async (n) => { for (let i = 0; i < n; i++) { p.st.clockOffset += 60_000; await sleep(1100); } };
  await minutes(2);
  assert.equal(dollars(), 0.14);
  p.drop();
  assert.ok(await p.reconnected());
  $("stopVideo").click();
  await sleep(1100);
  const before = dollars();
  assert.ok(before >= 0.14);
  await minutes(2);
  assert.ok(Math.abs(dollars() - before - 0.1) < 0.011, `${before} → ${dollars()}`);
  p.st.clockOffset += 3 * 3600_000;   // スリープ
  await sleep(1100);
  assert.ok(dollars() < 0.3);
  await p.finish();
  assert.match($("meter").textContent, /確定/);
  assert.ok(dollars() > 0.2);
  await p.start();
  assert.equal(dollars(), 0);
  await p.finish();
});

test("自動録画と録画ボタンを同期し、休止中は録画せず、再開後は別ファイルにする", async () => {
  const p = await openPage({rec:true});
  const { $ } = p;
  await p.start();
  $("autoRec").click();
  assert.equal(p.st.recorders[0].state,"inactive");
  $("autoRec").click();
  await sleep(40);
  assert.equal(p.st.recorders[1].state,"recording");
  p.st.recorders[1].emit(500);
  p.st.clockOffset += 5000;
  $("miniPause").click();
  assert.equal(p.st.recorders[1].state, "inactive");
  assert.match($("recordTime").textContent,/一時停止 00:05/);
  p.st.clockOffset += 30000;
  $("pauseRec").click();
  await sleep(40);
  p.st.recorders[2].emit(600);
  $("miniRec").click();
  assert.equal($("autoRec").checked, false);
  await p.finish();
  assert.equal($("results").hidden, false);
  assert.match($("resultTime").textContent,/録画 00:05/);
  assert.equal(p.st.completed.length,2);
  $("again").click();
  assert.equal($("results").hidden,true);
});

test("音声だけで開始した場合は録画予約を明示し、解除を共有後も維持", async () => {
  const p = await openPage({rec:true});
  const { $ } = p;
  $("shareFirst").checked = false;
  await p.start();
  assert.match($("rec").textContent,/録画予約を解除/);
  assert.equal($("liveSource").textContent,"音声のみ");
  assert.doesNotMatch($("status").textContent,/共有したタブ/);
  $("rec").click();
  $("screen").click();
  await sleep(60);
  assert.equal(p.st.recorders.length,0);
  assert.equal($("liveSource").textContent,"ブラウザータブ共有中");
  await p.finish();
});

test("小窓と本画面でミュートを共有し、マイクの交換・再接続でも解除しない", async () => {
  const p = await openPage();
  await p.start();
  p.$("miniMute").click();
  assert.equal(p.st.mics[0].enabled, false);
  assert.equal(p.$("mute").getAttribute("aria-pressed"),"true");
  p.st.mics[0].stop();
  p.st.mics[0].dispatchEvent(new Event("ended"));
  await p.$("fixMic").onclick();
  assert.equal(p.st.mics[1].enabled,false);
  p.drop();
  assert.ok(await p.reconnected());
  assert.equal(p.st.mics.at(-1).enabled,false);
  p.$("mute").click();
  assert.equal(p.st.mics.at(-1).enabled,true);
  await p.finish();
});

test("結果画面から案件名を付けて次の会話を開始でき、前の共有状態は残らない", async () => {
  const p = await openPage();
  await p.start();
  await p.finish();
  assert.equal(p.$("videoStatus").textContent, "");
  p.$("project").value = "新規案件";
  await p.start();
  assert.equal(p.$("results").hidden, true);
  await p.finish();
  assert.match(p.$("resultFiles").textContent, /project.json/);
});

test("休止中の発言を再開後の字幕に含めない", async () => {
  const p = await openPage({rec:true});
  await p.start();
  p.say("前半");
  p.st.recorders[0].emit(100);
  p.$("pauseRec").click();
  p.st.clockOffset += 100;
  p.say("休止中です");
  p.st.clockOffset += 100;
  p.$("pauseRec").click();
  await sleep(40);
  p.say("後半");
  p.st.recorders[1].emit(100);
  await p.finish();
  const cues = p.st.puts.filter(x=>x.name.endsWith(".vtt")).map(x=>x.body).join("");
  assert.match(cues,/前半/);
  assert.match(cues,/後半/);
  assert.doesNotMatch(cues,/休止中です/);
});

test("通話の終了では自動録画設定を変更しない", async () => {
  const p = await openPage({rec:true});
  await p.start();
  await p.finish();
  assert.equal(p.$("autoRec").checked,true);
  await p.start();
  assert.equal(p.st.recorders.length,2);
  await p.finish();
});

test("画面を選び直す途中で停止すると、遅れて返る画面全体の確認も送信も行わない", async () => {
  const p = await openPage({rec:true});
  await p.start();
  let prompts = 0;
  p.window.confirm = () => { prompts++; return true; };
  p.st.displaySurface = "monitor";
  const selection = p.$("screen").onclick();
  p.$("stopVideo").click();
  await selection;
  assert.equal(prompts,0);
  assert.deepEqual(p.st.screenTracks.map(t => t.readyState),["ended","ended"]);
  assert.equal(p.st.sentTracks.at(-1),null);
  assert.equal(p.st.recorders.length,1);
  assert.equal(p.$("preview").srcObject,null);
  await p.finish();
});

test("接続待ちの映像を停止しても会話は開始できる", async () => {
  const p = await openPage({rec:true});
  await p.connect();
  p.$("stopVideo").click();
  assert.equal(p.st.screenTracks[0].readyState,"ended");
  p.st.connections[0].channel.dispatchEvent(new MessageEvent("message",{data:JSON.stringify({type:"session.started"})}));
  await sleep(50);
  assert.equal(p.$("liveSource").textContent,"音声のみ");
  assert.equal(p.st.recorders.length,0);
  assert.equal(p.st.sentTracks.length,0);
  await p.finish();
});

async function shareMonitor(confirm) {
  const p = await openPage({rec:true});
  p.st.displaySurface = "monitor";
  p.window.confirm = confirm;
  await p.start();
  return p;
}

test("画面全体の録画だけを断れる。通常は切断と同時に画面も解放する", async () => {
  const prompts = [];
  const p = await shareMonitor(message => prompts.push(message) === 1);
  assert.equal(prompts.length,2);
  assert.match(prompts[1],/録画しますか/);
  assert.equal(p.st.recorders.length,0);
  assert.equal(p.$("monitorWarning").hidden,false);
  assert.equal(p.$("liveSource").textContent,"画面全体共有中");
  p.drop();
  assert.equal(p.st.screenTracks[0].readyState,"ended");
  assert.ok(await p.reconnected());
  assert.equal(p.$("monitorWarning").hidden,true);
  assert.equal(p.$("liveSource").textContent,"音声のみ");
  assert.equal(p.$("rec").textContent,"録画");
  await p.finish();
});

test("自動再開は同じ画面全体だけに適用し、再接続待ちの緊急停止で録画予約も解除する", async () => {
  let prompts = 0;
  const p = await shareMonitor(() => { prompts++; return true; });
  p.$("resumeMonitor").checked = true;
  p.drop();
  assert.equal(p.st.screenTracks[0].readyState,"live");
  assert.ok(await p.reconnected());
  assert.equal(prompts,2);
  assert.equal(p.st.recorders.length,2);
  p.drop();
  assert.equal(p.$("emergencyStop").hidden,false);
  p.$("emergencyStop").click();
  assert.equal(p.st.screenTracks[0].readyState,"ended");
  assert.equal(p.$("resumeMonitor").checked,false);
  assert.ok(await p.reconnected());
  assert.equal(p.$("liveSource").textContent,"音声のみ");
  p.st.displaySurface = "browser";
  await p.$("screen").onclick();
  assert.equal(p.st.recorders.length,2);
  await p.finish();
});

test("再接続中も小窓からタブを停止できる。OS・アプリ名は会話と記録に反映する", async () => {
  const p = await openPage();
  p.$("site").value = "Finder";
  p.$("os").value = "macOS";
  await p.start();
  assert.equal(p.st.sessions[0].os,"macOS");
  p.say("検索");
  assert.match((await p.saveText()).body,/サイト・アプリ：Finder\n- OS：macOS/);
  p.drop();
  p.$("miniVideo").click();
  assert.equal(p.st.screenTracks[0].readyState,"ended");
  assert.ok(await p.reconnected());
  assert.equal(p.$("liveSource").textContent,"音声のみ");
  await p.finish();
});

test("録画分割の準備中でも緊急停止で前の録画を即時停止する", async () => {
  const p = await openPage({rec:true});
  p.$("split").value = "5";
  await p.start();
  const first = p.st.recorders[0];
  p.st.clockOffset = 301000;
  first.emit(256);
  assert.equal(p.$("rec").textContent,"準備を中止");
  p.$("emergencyStop").click();
  assert.equal(first.state,"inactive");
  assert.equal(p.st.screenTracks[0].readyState,"ended");
  await p.finish();
  assert.equal(p.st.recorders.length,1);
});
