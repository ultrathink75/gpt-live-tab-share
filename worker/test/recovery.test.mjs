import assert from "node:assert/strict";
import {describe, it} from "node:test";
import {openPage, sleep, until, MB} from "./fake-browser.mjs";

const event = (p, type) => p.window.dispatchEvent(new p.window.Event(type));
const row = (p, file) => [...p.$("transferList").children].find(li => li.textContent.includes(file));
const action = (li, text) => [...li.querySelectorAll("button")].find(b => !b.hidden && b.textContent === text);

describe("接続と会話の境界", {concurrency:true}, () => {
  it("自動保存しなかった会話を次の接続失敗で送らない", async () => {
    const p = await openPage();
    p.$("autoText").click();
    await p.start();
    p.say("保存しない発言");
    await p.finish();
    p.$("autoText").click();
    p.st.sessionMode = "429";
    p.$("start").click();
    assert.ok(await until(() => !p.$("start").disabled,1000));
    assert.equal(p.st.putAttempts,0);
  });
  it("前回のダウンロード待ちを次の接続失敗で取り消さない", async () => {
    const p = await openPage({r2:false});
    await p.start();
    p.say("未取得");
    await p.finish();
    p.$("autoText").click();
    p.st.sessionMode = "429";
    p.$("start").click();
    assert.ok(await until(() => !p.$("start").disabled,1000));
    assert.ok(p.asksBeforeClose());
    p.$("savedList").querySelector("button").click();
    assert.equal(p.asksBeforeClose(),false);
  });
  it("初期設定を通信復旧後に重複なく取得する", async () => {
    const p = await openPage({offline:true});
    assert.ok(p.$("start").disabled);
    p.st.offline = false;
    event(p,"online");
    event(p,"focus");
    assert.ok(await until(() => !p.$("start").disabled,1000));
    assert.equal(p.$("voice").options.length,1);
  });
  it("終了タイマーを変更しても日次期限は延びない",async () => {
    const p = await openPage();
    p.st.limits = {enabled:true, remainingSeconds:60, usedSeconds:0, usedSessions:1};
    await p.start();
    p.st.clockOffset += 45000;
    p.$("timer").value = "5";
    p.$("timer").dispatchEvent(new p.window.Event("change"));
    await sleep(1150);
    assert.match(p.$("timerChip").textContent,/今日の上限 残り 0:1/);
    await p.finish();
  });
  it("一時停止後の再接続中に自動録画を解除できる",async () => {
    const p = await openPage({rec:true});
    await p.start();
    p.$("pauseRec").click();
    p.drop();
    p.$("autoRec").click();
    assert.ok(await p.reconnected());
    assert.equal(p.$("pauseRec").hidden,true);
    assert.equal(p.$("rec").textContent,"録画");
    p.$("rec").click();
    assert.ok(await until(() => p.st.recorders.length === 2,1000));
    await p.finish();
  });
});

describe("R2保存待ち", {concurrency:true}, () => {
  async function disconnected() {
    const p = await openPage({rec:true});
    await p.start();
    p.say("復旧試験");
    p.st.recorders[0].emit(MB);
    p.st.offline = true;
    await p.finish();
    assert.ok(row(p,".webm"));
    return p;
  }
  it("待たずに動画を受け取り、復旧後は再試行して保存する", async () => {
    const p = await disconnected();
    const video = row(p,".webm");
    assert.match(video.textContent,/次の試行まで/);
    action(video,"今すぐダウンロード").click();
    assert.equal(p.st.downloads.at(-1).size,MB);
    p.st.offline = false;
    action(video,"今すぐ再試行").click();
    assert.ok(await until(() => p.$("transferBox").hidden,2000));
    assert.equal(p.st.completed.length,1);
    assert.match(p.$("recoveryStatus").textContent,/復旧/);
    assert.equal(p.asksBeforeClose(),false);
  });
  it("中止した動画は復旧後も再送しない。字幕と本文は保存する", async () => {
    const p = await disconnected();
    action(row(p,".webm"),"R2送信を中止してダウンロード").click();
    p.st.offline = false;
    event(p,"online");
    assert.ok(await until(() => !p.asksBeforeClose(),2000));
    assert.equal(p.st.downloads.length,1);
    assert.equal(p.st.parts.length,0);
    assert.equal(p.st.completed.length,0);
    assert.equal(p.st.puts.length,2);
    assert.match(p.$("resultFiles").textContent,/送信中止/);
  });
  it("利用者変更時は送信前に止めてダウンロードを残す", async () => {
    const p = await disconnected();
    p.st.prefix = "other/";
    p.st.offline = false;
    event(p,"focus");
    assert.ok(await until(() => p.$("transferBox").hidden,2000));
    assert.equal(p.st.putAttempts,0);
    assert.equal(p.st.parts.length,0);
    assert.ok(p.asksBeforeClose());
    assert.match(p.$("savedList").textContent,/ダウンロード/);
  });
  it("字幕を先に取得したら、通信待ちが終わっても再びダウンロードを求めない", async () => {
    const p = await disconnected();
    action(row(p,".vtt"),"今すぐダウンロード").click();
    p.st.clockOffset = 11 * 60_000;
    event(p,"online");
    assert.ok(await until(() => p.$("transferBox").hidden,2000));
    assert.equal(p.st.downloads.length,1);
    assert.doesNotMatch(p.$("savedList").textContent,/vtt（字幕）/);
    assert.match(p.$("resultFiles").textContent,/vtt .*ダウンロード開始/);
  });
  it("元の利用者に戻ると動画、字幕、本文を再送信できる", async () => {
    const p = await disconnected();
    p.st.prefix = "other/";
    p.st.offline = false;
    event(p,"online");
    const retries = () => [...p.$("savedList").querySelectorAll("button")].filter(b => b.textContent === "R2に再送信");
    assert.ok(await until(() => retries().length === 3,2000));
    retries()[0].click();
    assert.ok(await until(() => retries().length === 3,1000));
    assert.equal(p.st.parts.length + p.st.putAttempts,0);
    p.st.prefix = "files/";
    for (const button of retries()) button.click();
    assert.ok(await until(() => !p.asksBeforeClose(),2000));
    assert.equal(p.st.completed.length,1);
    assert.equal(p.st.puts.length,2);
    assert.equal(retries().length,0);
    assert.doesNotMatch(p.$("resultFiles").textContent,/保存エラー|ダウンロード待ち/);
  });
});

it("録画の自動送信を中止したら、そのアップロードだけ破棄し、端末に動画を残す",async()=>{
  const p=await openPage({rec:true});
  await p.start();
  p.st.recorders[0].emit(8*MB);
  assert.ok(await until(()=>p.st.parts.length===1,1500));
  p.st.partFails=()=>true;
  p.st.recorders[0].emit(MB);
  await p.finish();
  action(row(p,".webm"),"R2送信を中止してダウンロード").click();
  assert.ok(await until(()=>p.st.aborted===1,1500));
  assert.equal(p.st.downloads.at(-1).size,9*MB);
  assert.equal(p.st.completed.length,0);
});
