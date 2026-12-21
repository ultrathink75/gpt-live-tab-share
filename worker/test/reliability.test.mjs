import { getEventListeners } from "node:events";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MB, openPage, sleep, until } from "./fake-browser.mjs";
describe("保存と送信の異常時", {concurrency:true}, () => {
  it("通話終了時に接続とデータチャネルの監視を解除する",async () => {
    const p = await openPage();
    await p.start();
    const peer = p.st.connections[0];
    const targets = [[peer,"track"],[peer,"connectionstatechange"],[peer.channel,"message"],[peer.channel,"close"]];
    for (const [target,type] of targets) assert.ok(getEventListeners(target,type).length);
    await p.finish();
    for (const [target,type] of targets) assert.equal(getEventListeners(target,type).length,0);
  });
  it("完了APIがログインHTMLを返しても成功扱いしない", async () => {
    const p = await openPage({rec:true});
    p.st.badAction = "/api/store/mpu-complete";
    await p.start();
    p.st.recorders[0].emit(128);
    await p.finish();
    assert.match(p.$("saveState").textContent,/保存エラー/);
    assert.match(p.$("savedList").textContent,/保存できませんでした/);
  });
  it("16本の未ダウンロード録画を全部残し、受け取った後は解放する",async () => {
    const p = await openPage({rec:true,r2:false});
    await p.start();
    for (let i=0;i<16;i++) {
      if (i) { p.$("rec").click(); await sleep(15); }
      p.st.recorders.at(-1).emit(1024);
      p.$("rec").click();
      await sleep(20);
    }
    const buttons = p.$("savedList").querySelectorAll("button");
    assert.equal(buttons.length,16);
    for (const recorder of p.st.recorders) {
      assert.equal(recorder.ondataavailable,null);
      assert.equal(recorder.onerror,null);
      assert.equal(recorder.onstop,null);
    }
    for (const b of [...buttons]) b.click();
    assert.equal(p.asksBeforeClose(),false);
    assert.equal(p.$("savedList").querySelectorAll("button").length,0);
    await p.finish();
  });
  it("フォルダ保存済みでも R2 の文字起こし・日記処理が終わるまで確認する",async () => {
    const p = await openPage({folder:true});
    let release;
    p.st.putHold = new Promise(r => {release=r;});
    await p.start(); p.say("ok");
    await p.finish();
    assert.ok(p.asksBeforeClose());
    release();
    assert.ok(await until(()=>!p.asksBeforeClose(),1000));
    p.st.diaryHold = new Promise(r => {release=r;});
    p.$("makeDiary").click();
    assert.ok(p.asksBeforeClose());
    release();
    assert.ok(await until(()=>!p.asksBeforeClose(),1000));
  });
  it("分割設定、R2送信待ち、最終記録の録画終了メモを反映する",async () => {
    const p = await openPage({rec:true});
    p.$("split").value = "5";
    p.$("project").value = "案件A";
    await p.start();
    p.st.recorders[0].emit(MB);
    assert.match(p.$("queueInfo").textContent,/R2送信待ち 1.0/);
    p.st.clockOffset = 301000;
    p.st.recorders[0].emit(256);
    assert.ok(await until(()=>p.st.recorders.length===2,1000));
    p.st.recorders[1].emit(256);
    await p.finish();
    assert.ok(p.st.puts.some(x=>x.name.endsWith("project.json") && JSON.parse(x.body).project==="案件A"));
    assert.match(p.st.puts.filter(x=>x.name.endsWith("transcript.md")).at(-1).body,/録画を区切りました（recording-02/);
  });
  it("送信休止に失敗したら送信中の表示を維持する", async () => {
    const p = await openPage();
    await p.start();
    p.st.failPause = true;
    await p.pause();
    assert.match(p.$("warn").textContent,/休止できません/);
    assert.match(p.$("liveBadge").textContent,/送信中/);
    await p.finish();
  });
});

it("R2の確定サイズが送信量と異なるときは成功表示をしない", async () => {
  const p = await openPage({rec:true});
  p.st.resultSize = 17;
  await p.start();
  p.st.recorders[0].emit(1024);
  await p.finish();
  assert.match(p.$("saveState").textContent,/保存エラー/);
  assert.match(p.$("savedList").textContent,/保存できませんでした/);
});

it("複数録画の合計が400MiBになったら停止し、ダウンロード後に保持量を減らす", async () => {
  const p = await openPage({rec:true,r2:false});
  await p.start();
  for (let i=0;i<2;i++) {
    const recorder = p.st.recorders.at(-1);
    // 合計の判定にはサイズ情報のみ必要。巨大な試験用ファイルの生成を避ける。
    recorder.ondataavailable({data:{size:200*MB}});
    if (i===0) {
      p.$("rec").click();
      await sleep(30);
      p.$("rec").click();
      await sleep(30);
    }
  }
  assert.match(p.$("warn").textContent,/400 MiB/);
  assert.equal(p.st.recorders.at(-1).state,"inactive");
  await sleep(30);
  p.$("savedList").querySelector("button").click();
  assert.match(p.$("queueInfo").textContent,/200.0 \/ 400/);
  await p.finish();
});

it("最初のR2パートが失敗しても動画を受け取るまで離脱警告を維持する", async () => {
  const p = await openPage({rec:true});
  p.st.partFails = () => true;
  await p.start();
  p.st.recorders[0].emit(MB);
  await p.finish();
  const button = () => p.$("savedList").querySelector("button");
  assert.ok(await until(() => button(), 7000));
  assert.equal(p.asksBeforeClose(),true);
  assert.match(p.$("saveState").textContent,/保存エラー.*ダウンロード待ち/);
  assert.doesNotMatch(p.$("saveState").textContent,/保存完了/);
  button().click();
  assert.equal(p.st.downloads.at(-1).size, MB);
  assert.equal(p.asksBeforeClose(),false);
});

it("途中までR2に残っていても全パートを含む動画を回収できる", async () => {
  const p = await openPage({rec:true});
  p.st.partFails = part => part > 1;
  await p.start();
  p.st.recorders[0].emit(9 * MB);
  await p.finish();
  const button = () => p.$("savedList").querySelector("button");
  assert.ok(await until(() => button(), 7000));
  assert.equal(p.st.completed[0].parts,1);
  button().click();
  assert.equal(p.st.downloads.at(-1).size,9 * MB);
  assert.equal(p.asksBeforeClose(),false);
});
