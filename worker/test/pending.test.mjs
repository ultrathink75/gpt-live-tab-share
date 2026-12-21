import {it} from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {IDBFactory, IDBObjectStore} from "fake-indexeddb";
import {openPage, until, sleep, MB} from "./fake-browser.mjs";

function browser() {
  const active = new Set();
  const locks = {
    async request(key, options, run) {
      const callback = run || options;
      if (active.has(key)) return callback(null);
      active.add(key);
      try { return await callback({name:key}); }
      finally { active.delete(key); }
    }
  };
  return {db:new IDBFactory(), locks};
}
const list = p => [...p.$("rescueList").children];
const click = (p, file, label) => {
  const row = list(p).find(li => li.textContent.includes(file));
  const button = [...row.querySelectorAll("button")].find(b => b.textContent === label);
  return button.onclick();
};
async function record(opts, enabled = true) {
  const p = await openPage({...opts,rec:true});
  assert.equal(p.$("keepPending").checked,false);
  if (enabled) p.$("keepPending").click();
  await p.start();
  p.say("保存テスト");
  p.st.recorders[0].emit(MB);
  p.st.offline = true;
  await p.finish();
  return p;
}
function resume(p) {
  p.st.offline = false;
  p.window.dispatchEvent(new p.window.Event("online"));
}
async function expire(p) {
  p.st.clockOffset = 11 * 60_000;
  p.window.dispatchEvent(new p.window.Event("online"));
  assert.ok(await until(() => p.$("transferBox").hidden,2500));
}
it("一時保存は初期状態で無効", async () => {
  const options = browser();
  const p = await record(options,false);
  await expire(p);
  assert.equal(list(await openPage(options)).length,0);
});
it("他のタブで送信中なら復元操作を止め、通信復旧後に一時保存を消す", async () => {
  const options = browser();
  const p = await record(options);
  assert.ok(await until(() => p.$("transferList").textContent.match(/一時保存済み/g)?.length === 3,1500));
  const other = await openPage(options);
  assert.ok(await until(() => list(other).length === 3,1500));
  await click(other,".webm","ダウンロード");
  assert.match(other.$("rescueStatus").textContent,/使用中/);
  assert.equal(other.st.downloads.length,0);
  resume(p);
  assert.ok(await until(() => !p.asksBeforeClose(),2500));
  await click(other,".webm","ダウンロード");
  assert.equal(list(other).length,0);
});
it("再読み込み後、元の利用者だけが動画と本文を再送し、字幕をダウンロード・削除できる", async () => {
  const options = browser();
  const p = await record(options);
  await expire(p);
  const stranger = await openPage({...options,prefix:"other/"});
  await sleep(30);
  assert.equal(list(stranger).length,0);
  const next = await openPage(options);
  next.window.confirm = () => true;
  assert.ok(await until(() => list(next).length === 3,1500));
  next.st.prefix = "other/";
  await click(next,".webm","ダウンロード");
  assert.equal(next.st.downloads.length,0);
  next.st.prefix = "files/";
  next.st.createFails = true;
  await click(next,".webm","R2に再送信");
  assert.equal(list(next).length,3);
  next.st.createFails = false;
  await click(next,".webm","R2に再送信");
  assert.equal(next.st.parts[0].size,MB);
  assert.equal(next.st.completed.length,1);
  await click(next,"transcript.md","R2に再送信");
  assert.match(next.st.puts[0].body,/保存テスト/);
  await click(next,".vtt","ダウンロード");
  assert.match(await next.st.downloads[0].text(),/WEBVTT/);
  assert.equal(list(next).length,1);
  next.window.confirm = () => false;
  await click(next,".vtt","端末から削除");
  assert.equal(list(next).length,1);
  next.window.confirm = () => true;
  await click(next,".vtt","端末から削除");
  assert.equal(list(next).length,0);
});
it("端末保存が拒否されてもR2への送信は続く", async () => {
  const options = browser();
  options.db.open = () => { throw new DOMException("full","QuotaExceededError"); };
  const p = await record(options);
  assert.match(p.$("rescueStatus").textContent,/空き容量/);
  resume(p);
  assert.ok(await until(() => !p.asksBeforeClose(),2500));
  assert.equal(p.st.completed.length,1);
  assert.equal(p.st.puts.length,2);
});
it("同じタブからの再送でメモリ上の未保存表示と端末の控えを解消する", async () => {
  const options = browser();
  const p = await record(options);
  await expire(p);
  p.window.confirm = () => true;
  p.st.offline = false;
  for (const file of [".webm",".vtt","transcript.md"]) await click(p,file,"R2に再送信");
  assert.equal(p.asksBeforeClose(),false);
  assert.equal(list(p).length,0);
  assert.equal(p.st.completed.length,1);
  assert.equal(p.st.puts.length,2);
});
it("送信を中止したファイルは端末の一時保存にも残さない", async () => {
  const options = browser();
  const p = await record(options);
  const video = [...p.$("transferList").children].find(li => li.textContent.includes(".webm"));
  const stop = [...video.querySelectorAll("button")].find(b => b.textContent.includes("中止"));
  stop.click();
  await expire(p);
  const next = await openPage(options);
  assert.ok(await until(() => list(next).length === 2,1500));
  assert.doesNotMatch(next.$("rescueList").textContent,/webm/);
});

async function recordingInProgress(options) {
  const p = await openPage({...options, rec:true});
  p.$("keepPending").click();
  await p.start();
  const recorder = p.st.recorders[0];
  for (const text of ["first-", "second-", "third"]) {
    recorder.ondataavailable({data:new Blob([text], {type:"video/webm"})});
  }
  assert.ok(await until(() => p.$("transferList").textContent.includes("端末に途中保存"),1500));
  return p;
}
async function fileStore(db, run) {
  const conn = await new Promise((resolve,reject) => {
    const req = db.open("tab-coach-pending",1);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise((resolve,reject) => {
      const tx = conn.transaction("files","readwrite");
      const req = run(tx.objectStore("files"));
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally { conn.close(); }
}
it("タブが消えた後、未完了動画は順番どおり取得でき、R2には再送できない", async () => {
  const options = browser();
  const p = await recordingInProgress(options);
  const other = await openPage(options);
  assert.ok(await until(() => list(other).length === 1,1500));
  await click(other,".webm","ダウンロード");
  assert.match(other.$("rescueStatus").textContent,/使用中/);
  // タブ終了でロックだけが解放され、一時保存のデータは残った状態を再現。
  const next = await openPage({...browser(),db:options.db});
  assert.ok(await until(() => list(next).length === 1,1500));
  assert.match(next.$("rescueList").textContent,/未完了/);
  assert.doesNotMatch(next.$("rescueList").textContent,/再送信/);
  await click(next,".webm","ダウンロード");
  assert.equal(await next.st.downloads[0].text(),"first-second-third");
  next.window.confirm = () => true;
  await click(next,".webm","端末から削除");
  assert.equal(await fileStore(options.db,s => s.count()),0);
  assert.equal(p.st.completed.length,0);
});
it("停止後に全断片を復元し、再送成功で動画の断片と管理情報を削除する",async () => {
  const options = browser();
  const p = await recordingInProgress(options);
  p.st.offline = true;
  await p.finish();
  await expire(p);
  const next = await openPage(options);
  next.window.confirm = () => true;
  assert.ok(await until(() => list(next).some(li => li.textContent.includes(".webm")),1500));
  assert.doesNotMatch(next.$("rescueList").textContent,/未完了/);
  await click(next,".webm","ダウンロード");
  assert.equal(await next.st.downloads[0].text(),"first-second-third");
  await click(next,".webm","R2に再送信");
  assert.equal(next.st.completed.length,1);
  assert.equal(next.st.parts[0].size,18);
  assert.ok((await fileStore(options.db,s => s.getAllKeys())).every(key => !key[2].endsWith(".webm")));
});
it("保存時に1 MiB単位で照合値を記録し、同じ容量の末尾の破損を検出する",async () => {
  const options = browser();
  const p = await recordingInProgress(options);
  const head = new Uint8Array(MB);
  p.st.recorders[0].ondataavailable({data:new Blob([head,"a"])});
  p.st.offline = true;
  await p.finish();
  await expire(p);
  const keys = await fileStore(options.db,s=>s.getAllKeys());
  const key = keys.find(key=>key[3]===4);
  const saved = await fileStore(options.db,s=>s.get(key));
  assert.deepEqual(saved.sha256,[head,"a"].map(data=>createHash("sha256").update(data).digest("hex")));
  await fileStore(options.db,s=>s.put({...saved,blob:new Blob([head,"b"])},key));
  const next = await openPage(options);
  assert.ok(await until(()=>list(next).some(row=>row.textContent.includes(".webm")),1500));
  next.window.confirm = () => true;
  await click(next,".webm","R2に再送信");
  assert.match(next.$("rescueStatus").textContent,/チェックサム.*断片 4/);
  assert.equal(next.st.parts.length,0);
  await click(next,".webm","プレビュー");
  assert.equal(next.$("filePreview").open,false);
  next.window.confirm = () => false;
  await click(next,".webm","ダウンロード");
  assert.equal(next.st.downloads.length,0);
  let warning;
  next.window.confirm = msg => {warning=msg;return true;};
  await click(next,".webm","ダウンロード");
  assert.match(warning,/破損/);
  assert.equal(await next.st.downloads[0].slice(-1).text(),"b");
  assert.ok(await fileStore(options.db,s=>s.get(key)));
});
it("保存時に一度だけ照合値の計算が失敗しても再計算で正常な録画を残す",async t => {
  const options = browser();
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  let attempts = 0;
  const mock = t.mock.method(crypto.subtle,"digest",async (...args)=>{
    if (args[1].byteLength === MB && ++attempts === 1) throw new Error("temporary");
    return digest(...args);
  });
  const p = await record(options);
  await expire(p);
  mock.mock.restore();
  assert.equal(attempts,2);
  const next = await openPage(options);
  assert.ok(await until(()=>list(next).length===3,1500));
  assert.doesNotMatch(next.$("rescueList").textContent,/照合不可/);
  await click(next,".webm","ダウンロード");
  assert.equal(next.st.downloads[0].size,MB);
});
it("途中の断片だけ照合不可でも後続を保存し、確認後に全断片を取り出せる",async t => {
  const options = browser();
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  const mock = t.mock.method(crypto.subtle,"digest",async (algorithm,bytes)=>{
    if (new TextDecoder().decode(bytes)==="second-") throw new Error("failed");
    return digest(algorithm,bytes);
  });
  const p = await recordingInProgress(options);
  p.st.offline = true;
  await p.finish();
  await expire(p);
  mock.mock.restore();
  const next = await openPage(options);
  assert.ok(await until(()=>list(next).some(row=>row.textContent.includes("照合不可")),1500));
  const row = list(next).find(row=>row.textContent.includes(".webm"));
  assert.match(row.textContent,/照合不可・断片 2/);
  assert.doesNotMatch(row.textContent,/未完了|再送信|プレビュー/);
  assert.equal(row.querySelectorAll("input").length,0);
  next.window.confirm = () => false;
  await click(next,".webm","ダウンロード");
  assert.equal(next.st.downloads.length,0);
  next.window.confirm = () => true;
  await click(next,".webm","ダウンロード");
  assert.equal(await next.st.downloads[0].text(),"first-second-third");
  assert.equal(next.st.completed.length,0);
});
it("復元時だけ照合できない場合は一括再送の選択を維持し、再度照合して送信する",async t => {
  const options = browser();
  const p = await record(options);
  await expire(p);
  const next = await openPage(options);
  assert.ok(await until(()=>list(next).length===3,1500));
  next.window.confirm = () => true;
  next.$("rescueAll").click();
  const mock = t.mock.method(crypto.subtle,"digest",async ()=>{throw new Error("failed");});
  await next.$("rescueSend").onclick();
  assert.match(next.$("rescueStatus").textContent,/計算できませんでした/);
  assert.equal(chosen(next).length,3);
  assert.equal(next.st.putAttempts+next.st.parts.length,0);
  await click(next,".webm","ダウンロード");
  assert.equal(next.st.downloads[0].size,MB);
  mock.mock.restore();
  await next.$("rescueSend").onclick();
  assert.equal(next.st.completed.length,1);
  assert.equal(list(next).length,0);
});
it("新形式で照合値が消えても旧形式として再送しない",async () => {
  const options = browser();
  const p = await record(options);
  await expire(p);
  const keys = await fileStore(options.db,s=>s.getAllKeys());
  const key = keys.find(key=>key[3]===1);
  const part = await fileStore(options.db,s=>s.get(key));
  delete part.sha256;
  await fileStore(options.db,s=>s.put(part,key));
  const next = await openPage(options);
  assert.ok(await until(()=>list(next).length===3,1500));
  next.window.confirm = () => true;
  next.$("rescueAll").click();
  await next.$("rescueSend").onclick();
  assert.match(next.$("rescueStatus").textContent,/チェックサム/);
  assert.equal(next.st.putAttempts+next.st.parts.length,0);
  assert.equal(chosen(next).length,2);
});
for (const [name,change,reason] of [
  ["途中の欠落",(files,key)=>files.delete([...key,2]),/断片 2/],
  ["末尾の欠落",(files,key)=>files.delete([...key,3]),/断片数/],
  ["番号の不一致",(files,key)=>files.put({part:1,blob:new Blob(["b"])},[...key,2]),/断片 2/],
  ["累積容量の不一致",(files,key)=>files.put({part:2,blob:new Blob(["b"]),bytes:9},[...key,2]),/累積容量/],
  ["合計容量の不一致",(files,key)=>files.put({part:3,blob:new Blob(["cc"])},[...key,3]),/サイズ/]
]) {
  it("一括再送の前に動画の"+name+"を検出し、該当動画だけ選択を解除する",async () => {
    const options = browser();
    await openPage(options);
    const folder = ["files/","20261220-121212"];
    const key = [...folder,"recording-01.webm"];
    await fileStore(options.db,files=>{
      files.put("vtt",[...folder,"recording-01.vtt"]);
      files.put({format:"chunks",copyId:"movie",count:3,bytes:3},key);
      for (const part of [1,2,3]) files.put({part,blob:new Blob(["x"]),bytes:part},[...key,part]);
      return change(files,key);
    });
    const p = await openPage(options);
    assert.ok(await until(()=>list(p).length===2,1500));
    p.window.confirm = () => true;
    p.$("rescueAll").click();
    await p.$("rescueSend").onclick();
    assert.match(p.$("rescueStatus").textContent,reason);
    assert.equal(p.st.putAttempts + p.st.parts.length,0);
    assert.equal(chosen(p).length,1);
    assert.match(chosen(p)[0].textContent,/\.vtt/);
    await p.$("rescueSend").onclick();
    assert.deepEqual(p.st.puts.map(x=>x.body),["vtt"]);
    assert.equal(list(p).length,1);
    assert.ok(await fileStore(options.db,files=>files.get(key)));
  });
}
it("断片が欠けた動画を再送せず、残りを削除できる",async () => {
  const options = browser();
  const p = await recordingInProgress(options);
  p.st.offline = true;
  await p.finish();
  await expire(p);
  const keys = await fileStore(options.db,s => s.getAllKeys());
  await fileStore(options.db,s => s.delete(keys.find(key => key[3] === 2)));
  p.window.confirm = () => true;
  const next = await openPage(options);
  next.window.confirm = () => true;
  assert.ok(await until(() => list(next).length > 0,1500));
  await click(next,".webm","R2に再送信");
  assert.match(next.$("rescueStatus").textContent,/一部が見つかりません/);
  assert.equal(next.st.parts.length,0);
  await click(next,".webm","端末から削除");
  assert.ok((await fileStore(options.db,s => s.getAllKeys())).every(key => !key[2].endsWith(".webm")));
});
it("従来の形式で一括保存された動画も復元できる",async () => {
  const options = browser();
  await openPage(options);
  await fileStore(options.db,s => s.put(new Blob(["old"]),["files/","20261220-123456","recording-01.webm"]));
  const next = await openPage(options);
  assert.ok(await until(() => list(next).length === 1,1500));
  await click(next,".webm","ダウンロード");
  assert.equal(await next.st.downloads[0].text(),"old");
});

it("会話中の文字起こしと字幕を最新の下書きとして復元し、完成版への上書きを防ぐ", async () => {
  const options = browser();
  const p = await openPage({...options,rec:true});
  p.$("keepPending").click();
  await p.start();
  p.st.recorders[0].emit(500);
  p.say("前半");
  p.say("後半");
  p.coachSays("回答");
  assert.ok(await until(() => p.$("draftStatus").textContent.includes(".vtt"),1500));
  const active = await openPage(options);
  assert.ok(await until(() => list(active).length === 3,1500));
  await click(active,".md","ダウンロード");
  assert.match(active.$("rescueStatus").textContent,/使用中/);
  assert.equal(active.st.downloads.length,0);
  await sleep(1100);
  const other = await openPage({...browser(),db:options.db,prefix:"another/"});
  await sleep(50);
  assert.equal(list(other).length,0);
  const next = await openPage({...browser(),db:options.db});
  assert.ok(await until(() => list(next).length === 3,1500));
  assert.equal(list(next).filter(li => li.textContent.includes("下書き")).length,2);
  assert.doesNotMatch(next.$("rescueList").textContent,/再送信/);
  await click(next,".md","ダウンロード");
  assert.match(await next.st.downloads[0].text(),/前半後半[\s\S]*回答/);
  await click(next,".vtt","ダウンロード");
  assert.match(await next.st.downloads[1].text(),/^WEBVTT[\s\S]*前半後半[\s\S]*回答/);
  next.window.confirm = () => true;
  await click(next,".md","端末から削除");
  assert.equal(list(next).length,2);
  assert.doesNotMatch(next.$("rescueList").textContent,/transcript/);
});
it("自動保存をオフにすると本文の下書きだけ削除し、字幕と動画は残す",async () => {
  const options = browser();
  const p = await openPage({...options,rec:true});
  p.$("keepPending").click();
  await p.start();
  p.st.recorders[0].emit(500);
  p.say("字幕");
  assert.ok(await until(() => p.$("draftStatus").textContent.includes("文字起こし"),1500));
  p.$("autoText").click();
  p.say("追加");
  await sleep(1100);
  assert.doesNotMatch(p.$("draftStatus").textContent,/文字起こし/);
  const keys = await fileStore(options.db,s => s.getAllKeys());
  assert.equal(keys.length,2);
  assert.ok(keys.every(key => !key[2].endsWith(".md")));
  assert.ok(keys.some(key => key[2].endsWith(".vtt")));
  await p.finish();
  assert.ok(await until(() => !p.asksBeforeClose(),1500));
  assert.ok(p.st.puts.every(item => !item.name.endsWith(".md")));
  assert.equal(await fileStore(options.db,s => s.count()),0);
});
it("文字起こしの下書きは録画なしでも残り、会話終了時に最新版へ移行する",async () => {
  const options = browser();
  const p = await openPage(options);
  p.$("keepPending").click();
  await p.start();
  p.say("録画なし");
  assert.ok(await until(() => p.$("draftStatus").textContent.includes("文字起こし"),1500));
  p.st.offline = true;
  p.say("終了直前");
  await p.finish();
  await expire(p);
  const keys = await fileStore(options.db,s => s.getAllKeys());
  assert.equal(keys.length,1);
  assert.equal(keys[0].length,3);
  assert.equal(keys[0][2],"transcript.md");
  assert.match((await fileStore(options.db,s => s.get(keys[0]))).text,/終了直前/);
  assert.equal(p.$("draftStatus").textContent,"");
  assert.match(p.$("rescueList").textContent,/再送信/);
});
it("R2未選択または一時保存オフでは会話中の書き込みをしない",async () => {
  for (const enabled of [false,true]) {
    const options = browser();
    const p = await openPage({...options,r2:!enabled,rec:true});
    if (enabled) p.$("keepPending").click();
    await p.start();
    p.st.recorders[0].emit(100);
    p.say("対象外");
    await sleep(60);
    assert.equal(await fileStore(options.db,s => s.count()),0);
    await p.finish();
  }
});
it("別タブで下書きから確定版に変わったとき、古い一覧から確定版を削除しない",async () => {
  const options = browser();
  const p = await openPage(options);
  p.$("keepPending").click();
  await p.start();
  p.say("会話中");
  assert.ok(await until(() => p.$("draftStatus").textContent.includes("文字起こし"),1500));
  const other = await openPage(options);
  other.window.confirm = () => true;
  assert.ok(await until(() => other.$("rescueList").textContent.includes("下書き"),1500));
  p.say("最後");
  p.st.offline = true;
  await p.finish();
  await expire(p);
  await click(other,".md","端末から削除");
  assert.match(other.$("rescueStatus").textContent,/状態が変わりました/);
  assert.match(other.$("rescueList").textContent,/再送信/);
  await click(other,".md","ダウンロード");
  assert.match(await other.st.downloads[0].text(),/最後/);
});

it("旧形式を含む復元一覧で、会話の順序・件数・日本語のバイト数・状態の絞り込みを確認する", async () => {
  const options = browser();
  await openPage(options);
  const older = ["files/","20261219-091011-abc123"];
  const newer = ["files/","20261220-151617-def456"];
  await fileStore(options.db, files => {
    files.put("保存", [...older,"transcript.md"]);
    files.put(new Blob(["old"]), [...older,"recording-01.webm"]);
    files.put("字幕", [...newer,"recording-01.vtt",0]);
    files.put({part:1,blob:new Blob(["one"])}, [...newer,"recording-01.webm",1]);
    files.put({part:2,blob:new Blob(["two"])}, [...newer,"recording-01.webm",2]);
    return files.put("対象外", ["other/",newer[1],"transcript.md"]);
  });
  const p = await openPage(options);
  assert.ok(await until(() => list(p).length === 4,1500));
  assert.match(p.$("rescueTotal").textContent,/全 4 件 ・ 合計 21 B/);
  assert.match(list(p)[0].textContent,/会話開始 2026\/12\/20 15:16:17 #def456/);
  assert.doesNotMatch(list(p)[0].textContent,/更新/);
  const filter = p.$("rescueFilter");
  for (const [kind, count, bytes] of [["ready",2,9],["draft",1,6],["partial",1,6]]) {
    filter.value = kind;
    filter.dispatchEvent(new p.window.Event("change"));
    assert.equal(list(p).filter(li => !li.hidden).length,count);
    assert.ok(p.$("rescueTotal").textContent.includes(`表示中 ${count} 件 ・ ${bytes} B`));
  }
  const original = list(p).find(li => !li.hidden);
  let prompt;
  p.window.confirm = message => { prompt = message; return false; };
  await [...original.querySelectorAll("button")].find(b => b.textContent === "端末から削除").onclick();
  assert.match(prompt,/#def456[\s\S]*recording-01.webm（6 B）/);
  assert.equal(list(p).length,4);
  await fileStore(options.db, files => files.delete([...newer,"recording-01.webm",1]));
  await fileStore(options.db, files => files.delete([...newer,"recording-01.webm",2]));
  await p.$("rescueRefresh").onclick();
  assert.equal(p.$("rescueEmpty").hidden,false);
  assert.match(p.$("rescueTotal").textContent,/全 3 件 ・ 合計 15 B/);
  await click(p, "transcript.md", "ダウンロード");
  assert.equal(await p.st.downloads[0].text(),"保存");
});
it("同じ下書きが更新された場合も古い表示からは削除しない",async () => {
  const options = browser();
  await openPage(options);
  const key = ["files/","20261220-123456","transcript.md",0];
  const write = (text,updatedAt) => fileStore(options.db, files =>
    files.put({format:"text",text,bytes:new Blob([text]).size,updatedAt},key));
  const now = Date.now();
  await write("前",now);
  const p = await openPage(options);
  assert.ok(await until(() => list(p).length === 1,1500));
  assert.match(list(p)[0].textContent,/3 B.*更新/);
  await write("更新後",now+1000);
  p.window.confirm = () => true;
  await click(p,".md","端末から削除");
  assert.match(p.$("rescueStatus").textContent,/状態が変わりました/);
  assert.match(list(p)[0].textContent,/9 B/);
  await click(p,".md","ダウンロード");
  assert.equal(await p.st.downloads[0].text(),"更新後");
});
it("録画中の複数の断片は累積容量で1件として表示する", async () => {
  const options = browser();
  await recordingInProgress(options);
  const p = await openPage({...browser(),db:options.db});
  assert.ok(await until(() => list(p).length === 1,1500));
  assert.match(p.$("rescueTotal").textContent,/全 1 件 ・ 合計 18 B/);
  assert.match(list(p)[0].textContent,/未完了.*更新/);
});

async function batchPage(options = browser()) {
  await openPage(options);
  const one = ["files/","20261221-203040-abcdef"];
  const two = ["files/","20261220-121212-123456"];
  await fileStore(options.db, files => {
    files.put("vtt", [...one,"recording-01.vtt"]);
    files.put(new Blob(["video"]), [...one,"recording-01.webm"]);
    files.put("text", [...one,"transcript.md"]);
    files.put("second", [...two,"transcript.md"]);
    files.put("draft", [...two,"recording-02.vtt",0]);
    return files.put({part:1,blob:new Blob(["partial"])}, [...two,"recording-02.webm",1]);
  });
  const p = await openPage(options);
  assert.ok(await until(() => list(p).length === 6,1500));
  p.window.confirm = () => true;
  return p;
}
const chosen = p => list(p).filter(li => li.querySelector("input")?.checked);
async function selectionPage() {
  const options = browser();
  const {window} = await openPage(options);
  options.sessionStorage = window.sessionStorage;
  const key = ["files/","20261221-203040-abcdef"];
  const text = {format:"text",text:"sample",updatedAt:123,bytes:6};
  await fileStore(options.db,files => {
    files.put({...text,copyId:"a"},[...key,"recording-01.vtt"]);
    files.put({...text,copyId:"b"},[...key,"transcript.md"]);
    return files.put("legacy",[...key,"recording-02.vtt"]);
  });
  const p = await openPage(options);
  assert.ok(await until(()=>list(p).length===3,1500));
  p.$("rescueAll").click();
  p.$("rescueSmallFirst").click();
  return {options,key,text};
}
it("再読み込みでは同じ版だけ選択を復元し、選択解除後は復元しない",async () => {
  const {options,key,text} = await selectionPage();
  await fileStore(options.db,files=>files.put({...text,copyId:"c"},[...key,"transcript.md"]));
  const p = await openPage(options);
  assert.ok(await until(()=>list(p).length===3,1500));
  assert.equal(chosen(p).length,1);
  assert.match(chosen(p)[0].textContent,/recording-01.vtt/);
  assert.match(p.$("rescueRestored").textContent,/1 件復元/);
  assert.equal(p.$("rescueSmallFirst").checked,true);
  assert.equal(p.st.putAttempts,0);
  chosen(p)[0].querySelector("input").click();
  assert.equal(p.$("rescueRestored").hidden,true);
  const next = await openPage(options);
  assert.ok(await until(()=>list(next).length===3,1500));
  assert.equal(chosen(next).length,0);
});
it("利用者が変わったときは選択や送信順を引き継がない",async () => {
  const {options,key,text} = await selectionPage();
  await fileStore(options.db,files=>files.put({...text,copyId:"b"},["other/",key[1],"transcript.md"]));
  const p = await openPage({...options,prefix:"other/"});
  assert.ok(await until(()=>list(p).length===1,1500));
  assert.equal(chosen(p).length,0);
  assert.equal(p.$("rescueSmallFirst").checked,false);
});
it("選択の保存が拒否されても手動で再送できる",async () => {
  const {options} = await selectionPage();
  const deny = () => { throw new Error("denied"); };
  const p = await openPage({...options,sessionStorage:{getItem:deny,setItem:deny,removeItem:deny}});
  assert.ok(await until(()=>list(p).length===3,1500));
  assert.equal(chosen(p).length,0);
  p.window.confirm = () => true;
  p.$("rescueAll").click();
  await p.$("rescueSend").onclick();
  assert.equal(p.st.putAttempts,3);
  assert.equal(list(p).length,0);
});
it("送信予定から同名の別会話だけを外し、確認取消後に選択を一括解除できる",async () => {
  const p = await batchPage();
  p.$("rescueAll").click();
  p.$("rescuePlan").open = true;
  p.$("rescueSmallFirst").click();
  const order = p.$("rescueOrder");
  assert.equal(order.children.length,4);
  assert.match(order.children[1].textContent,/transcript.md.*#abcdef/);
  assert.match(order.children[3].textContent,/transcript.md.*#123456/);
  order.children[1].querySelector("button").click();
  assert.equal(chosen(p).length,3);
  assert.equal(order.children.length,3);
  assert.match(p.$("rescueSelected").textContent,/3 件選択 ・ 14 B/);
  let prompt;
  p.window.confirm = msg => {prompt = msg; return false;};
  await p.$("rescueSend").onclick();
  assert.match(prompt,/1\. recording-01.vtt.*\n2\. recording-01.webm.*\n3\. transcript.md.*#123456/);
  assert.doesNotMatch(prompt,/transcript.md.*#abcdef/);
  assert.equal(chosen(p).length,3);
  p.$("rescueClear").click();
  assert.equal(chosen(p).length,0);
  assert.equal(p.$("rescuePlan").hidden,true);
  assert.equal(p.$("rescueSend").disabled,true);
  assert.equal(list(p).length,6);
  assert.equal(p.st.putAttempts,0);
});
it("種類を絞ると非表示の選択が外れ、字幕と文字起こしの確定版だけを再送できる",async () => {
  const p = await batchPage();
  const type = p.$("rescueType");
  const filter = value => {
    type.value = value;
    type.dispatchEvent(new p.window.Event("change"));
    return list(p).filter(row=>!row.hidden).length;
  };
  p.$("rescueAll").click();
  assert.equal(filter("video"),2);
  assert.equal(chosen(p).length,1);
  assert.equal(filter("vtt"),2);
  assert.equal(chosen(p).length,0);
  assert.equal(filter("md"),2);
  assert.equal(filter("text"),4);
  assert.match(p.$("rescueTotal").textContent,/表示中 4 件 ・ 18 B/);
  p.$("rescueAll").click();
  assert.equal(chosen(p).length,3);
  await p.$("rescueSend").onclick();
  assert.deepEqual(p.st.puts.map(x=>x.body),["vtt","text","second"]);
  assert.equal(p.st.completed.length,0);
  assert.equal(type.value,"text");
  assert.equal(filter("all"),3);
});
it("容量順では動画の失敗前に小さい本文まで送信し、再試行で重複させない",async () => {
  const p = await batchPage();
  p.$("rescueAll").click();
  p.$("rescueSmallFirst").click();
  let prompt;
  p.window.confirm = msg => { prompt = msg; return true; };
  p.st.createFails = true;
  await p.$("rescueSend").onclick();
  assert.match(prompt,/容量の小さい順/);
  assert.deepEqual(p.st.puts.map(x=>x.body),["vtt","text"]);
  assert.match(p.$("rescueStatus").textContent,/送信済み 2 \/ 4 件（7 B \/ 18 B）/);
  assert.equal(chosen(p).length,2);
  p.st.createFails = false;
  await p.$("rescueSend").onclick();
  assert.equal(p.st.completed.length,1);
  assert.deepEqual(p.st.puts.map(x=>x.body),["vtt","text","second"]);
});
it("確定版だけを選択し、確認取消時は何も送らない。完了後も下書きと未完了動画を残す",async () => {
  const p = await batchPage();
  assert.equal(p.$("rescueSend").disabled,true);
  p.$("rescueAll").click();
  assert.equal(chosen(p).length,4);
  assert.match(p.$("rescueSelected").textContent,/4 件選択 ・ 18 B/);
  let prompt;
  p.window.confirm = msg => {prompt = msg;return false;};
  await p.$("rescueSend").onclick();
  assert.match(prompt,/4 件（18 B）/);
  assert.match(prompt,/#abcdef[\s\S]*#123456/);
  assert.match(prompt,/上書き/);
  assert.equal(p.st.putAttempts,0);
  p.window.confirm = () => true;
  await p.$("rescueSend").onclick();
  assert.equal(p.st.completed.length,1);
  assert.deepEqual(p.st.puts.map(x => x.body),["vtt","text","second"]);
  assert.equal(list(p).length,2);
  assert.equal(p.$("rescueTools").hidden,true);
  assert.match(p.$("rescueStatus").textContent,/4 件の再送信が完了/);
});
for (const phase of ["事前照合","送信前の再確認"]) {
  it(phase+"の途中で停止すると、動画を最後まで読まず選択を残して再開できる",async t => {
    const options = browser();
    await openPage(options);
    const key = ["files/","20261221-203040-abcdef","recording-01.webm"];
    await fileStore(options.db,files=>files.put(new Blob([new Uint8Array(2*MB)]),key));
    const p = await openPage(options);
    assert.ok(await until(()=>list(p).length===1,1500));
    p.window.confirm = () => true;
    p.$("rescueAll").click();
    const read = Blob.prototype.arrayBuffer;
    const messages = [];
    let stopped = false;
    const mock = t.mock.method(Blob.prototype,"arrayBuffer",function() {
      const message = p.$("rescueStatus").textContent;
      messages.push(message);
      if (!stopped && message.includes(phase) && message.includes("50%")) {
        stopped = true;
        assert.equal(p.$("rescueStop").textContent,"照合を停止");
        assert.equal(p.$("rescueProgress").value,0.5);
        p.$("rescueStop").click();
      }
      return read.call(this);
    });
    await p.$("rescueSend").onclick();
    mock.mock.restore();
    assert.ok(stopped);
    assert.equal(messages.length,phase==="事前照合"?3:7);
    assert.match(p.$("rescueStatus").textContent,/照合を停止しました.*未送信 1 件/);
    assert.equal(p.st.parts.length,0);
    assert.equal(p.st.completed.length,0);
    assert.equal(chosen(p).length,1);
    assert.equal(p.asksBeforeClose(),false);
    await p.$("rescueSend").onclick();
    assert.equal(p.st.completed.length,1);
  });
}
it("送信中の停止指示は現在のファイルの後で反映し、残りの選択を維持する",async () => {
  const p = await batchPage();
  let release;
  p.st.putHold = new Promise(resolve => {release=resolve;});
  p.$("rescueAll").click();
  const running = p.$("rescueSend").onclick();
  assert.ok(await until(() => p.st.putAttempts === 1,1000));
  assert.equal(p.asksBeforeClose(),true);
  assert.equal(p.st.parts.length,0);
  assert.equal(p.$("rescueRefresh").disabled,true);
  assert.equal(p.$("rescueType").disabled,true);
  assert.equal(p.$("rescueSmallFirst").disabled,true);
  await p.$("rescueSend").onclick();
  p.$("rescueStop").click();
  release();
  await running;
  assert.equal(p.st.putAttempts,1);
  assert.equal(p.st.completed.length,0);
  assert.equal(chosen(p).length,3);
  assert.equal(p.asksBeforeClose(),false);
  assert.match(p.$("rescueStatus").textContent,/未送信 3 件（15 B）/);
  assert.equal(p.$("rescueType").disabled,false);
  assert.equal(p.$("rescueSmallFirst").disabled,false);
  await p.$("rescueSend").onclick();
  assert.equal(p.st.putAttempts,3);
  assert.equal(p.st.completed.length,1);
});
it("一括再送で一度だけ503になった本文を再試行し、次のファイルも保存する",async () => {
  const p = await batchPage();
  p.st.putFailures = 1;
  p.$("rescueAll").click();
  await p.$("rescueSend").onclick();
  assert.equal(p.st.putAttempts,4);
  assert.equal(p.st.completed.length,1);
  assert.equal(chosen(p).length,0);
});
it("一括再送中の短い通信断でも次の送信を保留し、手動で残りだけ再開できる",async () => {
  const p = await batchPage();
  let release;
  p.st.putHold = new Promise(resolve => {release=resolve;});
  p.$("rescueAll").click();
  const running = p.$("rescueSend").onclick();
  assert.ok(await until(() => p.st.putAttempts === 1,1000));
  p.st.browserOffline = true;
  p.window.dispatchEvent(new p.window.Event("offline"));
  assert.match(p.$("rescueStatus").textContent,/オフライン/);
  assert.equal(p.$("rescueStop").disabled,true);
  p.st.browserOffline = false;
  p.window.dispatchEvent(new p.window.Event("online"));
  release();
  await running;
  assert.equal(p.st.completed.length,0);
  assert.equal(chosen(p).length,3);
  assert.match(p.$("rescueStatus").textContent,/未送信 3 件.*手動/);
  assert.equal(p.$("rescueSend").disabled,false);
  await p.$("rescueSend").onclick();
  assert.equal(p.st.completed.length,1);
  assert.deepEqual(p.st.puts.map(x=>x.body),["vtt","text","second"]);
});
it("オフライン中は一括再送の確認を開かず、復帰後も送信を開始しない",async () => {
  const p = await batchPage();
  p.$("rescueAll").click();
  p.window.confirm = () => assert.fail("オフライン中の確認");
  p.st.browserOffline = true;
  p.window.dispatchEvent(new p.window.Event("offline"));
  await p.$("rescueSend").onclick();
  assert.equal(p.$("rescueOffline").hidden,false);
  assert.equal(p.$("rescueSend").disabled,true);
  p.st.browserOffline = false;
  p.window.dispatchEvent(new p.window.Event("online"));
  assert.equal(p.$("rescueOffline").hidden,true);
  assert.equal(p.$("rescueSend").disabled,false);
  assert.equal(chosen(p).length,4);
  assert.equal(p.st.putAttempts,0);
});
it("途中の動画で失敗したら送信済みだけ消し、再試行で先頭の字幕を重複送信しない",async () => {
  const p = await batchPage();
  p.$("rescueAll").click();
  p.st.createFails = true;
  await p.$("rescueSend").onclick();
  assert.match(p.$("rescueStatus").textContent,/送信済み 1 \/ 4 件.*recording-01.webm/);
  assert.equal(chosen(p).length,3);
  assert.equal(p.st.putAttempts,1);
  p.st.createFails = false;
  await p.$("rescueSend").onclick();
  assert.equal(p.st.completed.length,1);
  assert.equal(p.st.puts.filter(item => item.body==="vtt").length,1);
});
it("後続のファイルが使用中なら一件も送らず、確保済みのファイルを解放する",async () => {
  const options = browser();
  const p = await batchPage(options);
  p.$("rescueAll").click();
  const name = "tab-coach-pending/"+JSON.stringify(["files/","20261221-203040-abcdef","transcript.md"]);
  await options.locks.request(name,async () => {
    await p.$("rescueSend").onclick();
    assert.match(p.$("rescueStatus").textContent,/1件も送信していません.*#abcdef.*transcript.md.*使用中/);
    assert.equal(p.st.putAttempts,0);
    assert.equal(p.st.parts.length,0);
    assert.equal(chosen(p).length,4);
    assert.equal(p.asksBeforeClose(),false);
    await click(p,".vtt","ダウンロード");
    assert.equal(p.st.downloads.length,1);
  });
  await p.$("rescueSend").onclick();
  assert.equal(p.st.completed.length,1);
  assert.equal(p.st.putAttempts,3);
});
it("一括再送の先頭を処理中は別タブから後続を削除できず、未選択のファイルは操作できる",async () => {
  const options = browser();
  const p = await batchPage(options);
  const other = await openPage(options);
  assert.ok(await until(()=>list(other).length===6,1500));
  other.window.confirm = () => true;
  p.$("rescueType").value = "text";
  p.$("rescueType").dispatchEvent(new p.window.Event("change"));
  p.$("rescueAll").click();
  let release;
  p.st.putHold = new Promise(resolve => {release=resolve;});
  const running = p.$("rescueSend").onclick();
  try {
    assert.ok(await until(()=>p.st.putAttempts===1,1000));
    await click(other,"transcript.md","端末から削除");
    assert.match(other.$("rescueStatus").textContent,/使用中/);
    await click(other,".webm","ダウンロード");
    assert.equal(other.st.downloads.length,1);
    p.$("rescueStop").click();
  } finally {
    release();
    await running;
  }
  assert.equal(chosen(p).length,2);
  await click(other,"transcript.md","ダウンロード");
  assert.equal(other.st.downloads.length,2);
});
it("後続の確定版が別タブで送信済みなら先頭も送らず、未変更の選択を残す",async () => {
  const options = browser();
  const p = await batchPage(options);
  p.$("rescueAll").click();
  await fileStore(options.db,files=>files.put(true,["files/","20261220-121212-123456","transcript.md","sent"]));
  await p.$("rescueSend").onclick();
  assert.equal(p.st.putAttempts,0);
  assert.equal(p.st.completed.length,0);
  assert.match(p.$("rescueStatus").textContent,/1件も送信していません.*#123456.*transcript.md.*R2送信済み/);
  assert.equal(chosen(p).length,3);
  await p.$("rescueSend").onclick();
  assert.deepEqual(p.st.puts.map(x=>x.body),["vtt","text"]);
  assert.equal(p.st.completed.length,1);
});
it("一括再送の事前確認で削除と旧形式の容量変更を検出し、変更分だけ選択を外す",async () => {
  const options = browser();
  const p = await batchPage(options);
  p.$("rescueAll").click();
  await fileStore(options.db,files=>{
    files.delete(["files/","20261221-203040-abcdef","recording-01.webm"]);
    return files.put("changed",["files/","20261220-121212-123456","transcript.md"]);
  });
  await p.$("rescueSend").onclick();
  assert.equal(p.st.putAttempts,0);
  assert.match(p.$("rescueStatus").textContent,/2 件に変更.*recording-01.webm.*確定版/);
  assert.equal(chosen(p).length,2);
  assert.equal(list(p).length,5);
});
it("旧形式の同じ容量の本文と動画が差し替わると送信せず、変更分だけ選択を外す",async () => {
  const options = browser();
  const p = await batchPage(options);
  p.$("rescueAll").click();
  await fileStore(options.db,files=>{
    files.put(new Blob(["other"]),["files/","20261221-203040-abcdef","recording-01.webm"]);
    return files.put("sample",["files/","20261220-121212-123456","transcript.md"]);
  });
  await p.$("rescueSend").onclick();
  assert.equal(p.st.putAttempts,0);
  assert.equal(p.st.completed.length,0);
  assert.match(p.$("rescueStatus").textContent,/2 件に変更/);
  assert.equal(chosen(p).length,2);
  assert.equal(chosen(p).some(row=>row.textContent.includes("#123456")),false);
});
for (const action of ["プレビュー","ダウンロード","R2に再送信","端末から削除"]) {
  it("個別の「"+action+"」の照合を中断すると操作を実行せず、再試行できる",async t => {
    const options = browser();
    await openPage(options);
    const key = ["files/","20261221-203040-abcdef","recording-01.webm"];
    await fileStore(options.db,files=>files.put(new Blob([new Uint8Array(2*MB)]),key));
    const p = await openPage(options);
    assert.ok(await until(()=>list(p).length===1,1500));
    p.window.confirm = () => true;
    p.$("rescueAll").click();
    const checks = p.$("rescueChecks");
    const read = Blob.prototype.arrayBuffer;
    let reads = 0;
    const mock = t.mock.method(Blob.prototype,"arrayBuffer",function() {
      if (++reads === 3) {
        assert.ok(checks.textContent.includes(action));
        assert.match(checks.textContent,/#abcdef.*recording-01.webm.*50%/);
        assert.equal(checks.querySelector("progress").value,0.5);
        checks.querySelector("button").click();
      }
      return read.call(this);
    });
    await click(p,".webm",action);
    mock.mock.restore();
    assert.equal(reads,3);
    assert.match(p.$("rescueStatus").textContent,/照合を停止.*実行していません/);
    assert.equal(checks.children.length,0);
    assert.equal(p.$("filePreview").open,false);
    assert.equal(chosen(p).length,1);
    assert.equal(p.st.downloads.length+p.st.parts.length+p.st.completed.length,0);
    assert.equal(await fileStore(options.db,files=>files.count()),1);
    assert.equal(p.asksBeforeClose(),false);
    await click(p,".webm","ダウンロード");
    assert.equal(p.st.downloads.length,1);
    assert.equal(checks.children.length,0);
  });
}
it("旧形式の動画の1 MiB以降だけが変わっても、古い一覧から削除しない",async () => {
  const options = browser();
  await openPage(options);
  const key = ["files/","20261220-121212-123456","recording-01.webm"];
  const write = end => fileStore(options.db,files=>files.put(new Blob([new Uint8Array(MB),end]),key));
  await write("a");
  const p = await openPage(options);
  assert.ok(await until(()=>list(p).length===1,1500));
  p.window.confirm = () => true;
  await write("b");
  await click(p,".webm","端末から削除");
  assert.match(p.$("rescueStatus").textContent,/状態が変わりました/);
  const saved = await fileStore(options.db,files=>files.get(key));
  assert.equal(await saved.slice(MB).text(),"b");
  await click(p,".webm","端末から削除");
  assert.equal(list(p).length,0);
});
it("識別子のない分割動画は同じ容量の断片の差し替えを検出し、再確認後に送信できる",async () => {
  const options = browser();
  await openPage(options);
  const key = ["files/","20261220-121212-123456","recording-01.webm"];
  await fileStore(options.db,files=>{
    files.put({format:"chunks",count:1,bytes:3,updatedAt:123},key);
    return files.put({part:1,blob:new Blob(["old"])},[...key,1]);
  });
  const p = await openPage(options);
  assert.ok(await until(()=>list(p).length===1,1500));
  p.window.confirm = () => true;
  p.$("rescueAll").click();
  await fileStore(options.db,files=>files.put({part:1,blob:new Blob(["new"])},[...key,1]));
  await p.$("rescueSend").onclick();
  assert.equal(chosen(p).length,0);
  assert.equal(p.st.completed.length,0);
  p.$("rescueAll").click();
  await p.$("rescueSend").onclick();
  assert.equal(p.st.completed.length,1);
});
it("同じ日時と容量でも後続のファイルの識別子が変わると一括再送を開始しない",async () => {
  const {options,key,text} = await selectionPage();
  const p = await openPage(options);
  assert.ok(await until(()=>chosen(p).length===2,1500));
  p.window.confirm = () => true;
  await fileStore(options.db,files=>files.put({...text,copyId:"new"},[...key,"transcript.md"]));
  await p.$("rescueSend").onclick();
  assert.equal(p.st.putAttempts,0);
  assert.match(p.$("rescueStatus").textContent,/transcript.md.*更新/);
  assert.equal(chosen(p).length,1);
});
it("事前確認を通過した後でも旧形式の容量が変わった動画を送らない",async () => {
  const options = browser();
  const p = await batchPage(options);
  p.$("rescueAll").click();
  let release;
  p.st.putHold = new Promise(resolve => {release=resolve;});
  const running = p.$("rescueSend").onclick();
  assert.ok(await until(()=>p.st.putAttempts===1,1000));
  await fileStore(options.db,files=>files.put(new Blob(["replacement"]),["files/","20261221-203040-abcdef","recording-01.webm"]));
  release();
  await running;
  assert.equal(p.st.completed.length,0);
  assert.match(p.$("rescueStatus").textContent,/送信済み 1 \/ 4 件.*状態が変わりました/);
  assert.equal(chosen(p).length,2);
});
it("一括再送中も各ファイルの前に利用者を確認する",async () => {
  const p = await batchPage();
  p.$("rescueAll").click();
  let release;
  p.st.putHold = new Promise(resolve => {release=resolve;});
  const running = p.$("rescueSend").onclick();
  assert.ok(await until(() => p.st.putAttempts === 1,1000));
  p.st.prefix = "other/";
  release();
  await running;
  assert.equal(p.st.parts.length,0);
  assert.equal(p.st.putAttempts,1);
  assert.equal(chosen(p).length,3);
  assert.match(p.$("rescueStatus").textContent,/元の利用者/);
});
it("同じタブの一括再送では端末の控えとメモリ上の未保存表示を解消する",async () => {
  const p = await record(browser());
  await expire(p);
  p.st.offline = false;
  p.window.confirm = () => true;
  p.$("rescueAll").click();
  await p.$("rescueSend").onclick();
  assert.equal(p.asksBeforeClose(),false);
  assert.equal(list(p).length,0);
  assert.equal(p.st.completed.length,1);
  assert.equal(p.st.puts.length,2);
});
it("一覧照合中に動画を外し、先に並ぶ字幕を選んでも最新の選択を維持する",async t => {
  const p = await batchPage();
  const [subtitle,video] = list(p);
  video.querySelector("input").click();
  const read = Blob.prototype.arrayBuffer;
  let reads = 0;
  t.mock.method(Blob.prototype,"arrayBuffer",function() {
    if (++reads === 1) {
      subtitle.querySelector("input").click();
      video.querySelector("input").click();
    }
    return read.call(this);
  });
  await p.$("rescueRefresh").onclick();
  assert.equal(reads,1);
  assert.equal(chosen(p).length,1);
  assert.match(chosen(p)[0].textContent,/recording-01.vtt/);
  assert.equal(p.$("rescueRefreshInfo").hidden,true);
});
it("一覧照合中に新しく選んだ字幕も内容が違えばチェックを引き継がない",async t => {
  const options = browser();
  const p = await batchPage(options);
  const [subtitle,video] = list(p);
  video.querySelector("input").click();
  await fileStore(options.db,files=>files.put("new",["files/","20261221-203040-abcdef","recording-01.vtt"]));
  const read = Blob.prototype.arrayBuffer;
  t.mock.method(Blob.prototype,"arrayBuffer",function() {
    if (!subtitle.querySelector("input").checked) subtitle.querySelector("input").click();
    return read.call(this);
  });
  await p.$("rescueRefresh").onclick();
  assert.equal(chosen(p).length,1);
  assert.match(chosen(p)[0].textContent,/recording-01.webm/);
});
it("一覧の再更新で古い動画の読み取りを打ち切り、新しい結果だけを表示する",async t => {
  const p = await batchPage();
  list(p)[1].querySelector("input").click();
  let newer, reads = 0;
  const read = Blob.prototype.arrayBuffer;
  t.mock.method(Blob.prototype,"arrayBuffer",function() {
    if (++reads === 1) newer = p.$("rescueRefresh").onclick();
    return read.call(this);
  });
  await p.$("rescueRefresh").onclick();
  await newer;
  assert.equal(reads,3);
  assert.equal(chosen(p).length,1);
  assert.equal(p.$("rescueRefreshInfo").hidden,true);
  assert.doesNotMatch(p.$("rescueStatus").textContent,/確認できません/);
});
it("会話と状態の絞り込みで隠れた項目は再送せず、更新後も表示中の選択を維持する",async () => {
  const p = await batchPage();
  const session = p.$("rescueSession");
  assert.equal(p.$("rescueSessionLabel").hidden,false);
  assert.equal(session.options.length,3);
  p.$("rescueAll").click();
  session.value = "20261220-121212-123456";
  session.dispatchEvent(new p.window.Event("change"));
  assert.equal(chosen(p).length,1);
  assert.match(p.$("rescueTotal").textContent,/表示中 3 件/);
  p.$("rescueFilter").value = "draft";
  p.$("rescueFilter").dispatchEvent(new p.window.Event("change"));
  assert.equal(chosen(p).length,0);
  assert.equal(p.$("rescueTools").hidden,true);
  p.$("rescueFilter").value = "ready";
  p.$("rescueFilter").dispatchEvent(new p.window.Event("change"));
  p.$("rescueAll").click();
  await p.$("rescueRefresh").onclick();
  assert.equal(session.value,"20261220-121212-123456");
  assert.equal(chosen(p).length,1);
  await p.$("rescueSend").onclick();
  assert.deepEqual(p.st.puts.map(x => x.body),["second"]);
  assert.equal(p.st.completed.length,0);
  assert.equal(p.$("rescueEmpty").hidden,false);
});
it("個別選択後の全選択は一部選択状態を示し、未選択の録画は送らない",async () => {
  const p = await batchPage();
  list(p)[0].querySelector("input").click();
  assert.equal(p.$("rescueAll").indeterminate,true);
  assert.match(p.$("rescueSelected").textContent,/1 件選択 ・ 3 B/);
  await p.$("rescueSend").onclick();
  assert.deepEqual(p.st.puts.map(x => x.body),["vtt"]);
  assert.equal(p.st.completed.length,0);
  assert.equal(list(p).length,5);
  assert.equal(p.$("rescueSend").disabled,true);
});

// 文字の確定時の下書き削除は通し、ファイル単位の一括削除だけを失敗させる。
function blockFileRemoval(t) {
  const remove = IDBObjectStore.prototype.delete;
  return t.mock.method(IDBObjectStore.prototype,"delete",function(key) {
    const req = remove.call(this,key);
    if (this.name === "files" && key.lower?.length === 3) this.transaction.abort();
    return req;
  });
}
it("R2成功後に端末削除が失敗しても、送信済みを再読み込み後に再送せず片付けられる",async t => {
  const options = browser();
  const p = await record(options);
  await expire(p);
  p.st.offline = false;
  p.window.confirm = () => true;
  const blocked = blockFileRemoval(t);
  p.$("rescueAll").click();
  await p.$("rescueSend").onclick();
  assert.match(p.$("rescueStatus").textContent,/3 件の再送信が完了/);
  assert.match(p.$("cleanupNotice").textContent,/送信済み.*3 件/);
  assert.equal(p.asksBeforeClose(),false);
  assert.equal(p.st.completed.length,1);
  assert.equal(p.st.puts.length,2);
  assert.equal(p.$("rescueTools").hidden,true);
  blocked.mock.restore();
  const next = await openPage(options);
  assert.ok(await until(() => list(next).length===3,1500));
  assert.equal(list(next).filter(li=>li.dataset.kind==="sent").length,3);
  assert.doesNotMatch(next.$("rescueList").textContent,/再送信/);
  assert.equal(next.$("rescueList").querySelectorAll("input").length,0);
  await click(next,".webm","ダウンロード");
  assert.equal(next.st.downloads[0].size,MB);
  next.window.confirm = () => true;
  for (const file of [".webm",".vtt","transcript.md"]) await click(next,file,"端末から削除");
  assert.equal(next.st.putAttempts + next.st.parts.length,0);
  assert.equal(next.$("cleanupNotice").textContent,"");
  assert.equal(next.$("showSent").hidden,true);
  assert.equal(await fileStore(options.db,s=>s.count()),0);
});
it("別タブで送信済みになったファイルは古い一覧でも再送しない",async t => {
  const options = browser();
  const p = await record(options);
  await expire(p);
  const next = await openPage(options);
  assert.ok(await until(() => list(next).length===3,1500));
  p.st.offline = false;
  p.window.confirm = next.window.confirm = () => true;
  blockFileRemoval(t);
  await click(next,".md","R2に再送信");
  assert.match(next.$("rescueStatus").textContent,/R2に保存しました/);
  await click(p,".md","R2に再送信");
  assert.equal(p.st.putAttempts,0);
  assert.match(p.$("rescueStatus").textContent,/R2送信済み/);
  assert.equal(next.st.putAttempts,1);
  assert.equal(next.$("showSent").hidden,false);
  next.$("rescueType").value = "video";
  next.$("showSent").click();
  assert.equal(next.$("rescueType").value,"all");
  assert.equal(next.$("rescueFilter").value,"sent");
  assert.equal(list(next).filter(li=>!li.hidden).length,1);
});
it("通常の自動保存で端末削除だけ失敗した場合にも、R2 の結果と区別して表示する",async t => {
  const p = await record(browser());
  blockFileRemoval(t);
  resume(p);
  assert.ok(await until(() => !p.asksBeforeClose() && list(p).length===3,2500));
  assert.equal(p.st.completed.length,1);
  assert.equal(p.st.puts.length,2);
  assert.doesNotMatch(p.$("saveState").textContent,/保存エラー/);
  assert.match(p.$("cleanupNotice").textContent,/送信済み.*3 件/);
  assert.equal(p.$("rescueTools").hidden,true);
});
it("送信済みの記録と削除の両方を拒否された場合はこのタブでだけ重複を防ぐ",async t => {
  const p = await batchPage();
  const put = IDBObjectStore.prototype.put;
  t.mock.method(IDBObjectStore.prototype,"put",function(value,key) {
    const req = put.call(this,value,key);
    if (key?.[3] === "sent") this.transaction.abort();
    return req;
  });
  blockFileRemoval(t);
  await click(p,"transcript.md","R2に再送信");
  assert.equal(p.st.putAttempts,1);
  assert.match(p.$("cleanupNotice").textContent,/このタブだけ/);
  assert.equal(list(p).filter(li=>li.dataset.kind==="sent").length,1);
  assert.equal(p.$("rescueList").querySelectorAll("input").length,3);
});

// 通知は実際の BroadcastChannel を使い、各テストのタブを別の名前空間に分ける。
function linkedBrowser(t) {
  const scope = crypto.randomUUID();
  const messages = [];
  class Channel extends BroadcastChannel {
    constructor(name) {
      super(scope + name);
      t.after(() => this.close());
    }
    postMessage(data) {
      messages.push(data);
      super.postMessage(data);
    }
  }
  return {...browser(),channel:Channel,messages};
}
it("タブ間の再送通知で成功したファイルだけメモリから解放し、残りの一括再送で未保存を解消する",async t => {
  const options = linkedBrowser(t);
  const original = await record(options);
  const second = await openPage(options);
  await expire(original);
  assert.ok(await until(() => list(second).length === 3,1500));
  second.window.confirm = () => true;
  original.st.offline = false;
  const retryButtons = () => [...original.$("savedList").querySelectorAll("button")].filter(b=>b.textContent==="R2に再送信");
  assert.equal(retryButtons().length,3);
  const stale = retryButtons().find(b => b.parentElement.textContent.includes(".webm"));
  await click(second,".webm","R2に再送信");
  assert.ok(await until(() => retryButtons().length === 2 && list(original).length === 2,1500));
  assert.ok(original.asksBeforeClose());
  await stale.onclick();
  assert.equal(original.st.parts.length,0);
  assert.equal(second.st.completed.length,1);
  second.$("rescueAll").click();
  await second.$("rescueSend").onclick();
  assert.ok(await until(() => !original.asksBeforeClose() && !list(original).length,1500));
  assert.equal(retryButtons().length,0);
  assert.doesNotMatch(original.$("resultFiles").textContent,/保存エラー|ダウンロード待ち/);
  assert.equal(original.$("saveState").textContent,"保存完了");
  assert.equal(second.st.puts.length,2);
  assert.equal(options.messages.filter(m=>m.uploaded).length,3);
  for (const message of options.messages) {
    assert.deepEqual(Object.keys(message),["uploaded"]);
    if (message.uploaded) assert.match(message.uploaded,/^[a-f0-9-]{36}$/);
  }
});
it("別タブでの手動削除は送信成功として扱わず、元の録画をダウンロードできる",async t => {
  const options = linkedBrowser(t);
  const p = await record(options);
  await expire(p);
  const other = await openPage(options);
  other.window.confirm = () => true;
  await click(other,".webm","端末から削除");
  assert.ok(await until(() => list(p).length===2,1500));
  const row = [...p.$("savedList").children].find(li => li.textContent.includes(".webm") && li.querySelector("button"));
  let asked = false;
  p.window.confirm = () => {asked=true;return false;};
  await [...row.querySelectorAll("button")].find(b=>b.textContent==="R2に再送信").onclick();
  assert.equal(asked,true);
  assert.ok(p.asksBeforeClose());
  row.querySelector("button").click();
  assert.equal(p.st.downloads[0].size,MB);
  assert.equal(other.st.completed.length,0);
});
it("別タブで送信に失敗した場合は元のタブの保存待ちを維持する",async t => {
  const options = linkedBrowser(t);
  const p = await record(options);
  await expire(p);
  const other = await openPage(options);
  other.window.confirm = () => true;
  other.st.createFails = true;
  await click(other,".webm","R2に再送信");
  assert.equal(options.messages.filter(m=>m.uploaded).length,0);
  assert.equal(list(p).length,3);
  assert.ok(p.asksBeforeClose());
});
it("タブ間通知が使えず別のタブから控えが消えた場合、再送の前に上書き確認を行う",async () => {
  const options = browser();
  const p = await record(options);
  await expire(p);
  p.st.offline = false;
  const other = await openPage(options);
  other.window.confirm = () => true;
  await click(other,".webm","R2に再送信");
  const retry = [...p.$("savedList").querySelectorAll("button")].find(b=>b.textContent==="R2に再送信" && b.parentElement.textContent.includes(".webm"));
  let prompt;
  p.window.confirm = message => { prompt = message; return false; };
  await retry.onclick();
  assert.match(prompt,/別のタブ/);
  assert.equal(p.st.parts.length,0);
  assert.ok(p.asksBeforeClose());
});
it("識別子の違う確定版は同じ日時とサイズでも元のタブの再送対象から外す",async t => {
  const options = linkedBrowser(t);
  const p = await record(options);
  await expire(p);
  const other = await openPage(options);
  other.window.confirm = () => true;
  assert.ok(await until(() => list(other).length === 3,1500));
  const keys = await fileStore(options.db,s=>s.getAllKeys());
  const key = keys.find(key => key[2] === "transcript.md");
  const data = await fileStore(options.db,s=>s.get(key));
  await fileStore(options.db,s=>s.put({...data,copyId:crypto.randomUUID()},key));
  await click(other,".md","R2に再送信");
  assert.equal(other.st.putAttempts,0);
  assert.match(other.$("rescueStatus").textContent,/状態が変わりました/);
  await click(other,".md","R2に再送信");
  assert.equal(other.st.putAttempts,1);
  assert.ok(await until(()=>list(p).length===2,1500));
  assert.match(p.$("savedList").textContent,/文字起こし（まだ保存/);
  assert.ok(p.asksBeforeClose());
});
it("別の利用者の通知では控えの識別子が一致しても未保存状態を変えない",async t => {
  const options = linkedBrowser(t);
  const p = await record(options);
  await expire(p);
  const keys = await fileStore(options.db,s=>s.getAllKeys());
  const key = keys.find(key => key[2] === "transcript.md");
  const data = await fileStore(options.db,s=>s.get(key));
  const other = new options.channel("tab-coach-pending/another/");
  other.postMessage({uploaded:data.copyId});
  await sleep(50);
  assert.equal(list(p).length,3);
  assert.match(p.$("savedList").textContent,/文字起こし（まだ保存/);
  assert.ok(p.asksBeforeClose());
});

it("下書きのプレビューは本文をそのまま表示し、閉じると画面から消して控えを残す",async () => {
  const options = browser();
  await openPage(options);
  const text = "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n<b>会話</b>";
  await fileStore(options.db,files => files.put(text,["files/","20261220-123456","recording-01.vtt",0]));
  const p = await openPage(options);
  assert.ok(await until(() => list(p).length===1,1500));
  await click(p,".vtt","プレビュー");
  assert.equal(p.$("filePreview").open,true);
  assert.equal(p.$("filePreviewText").textContent,text);
  assert.equal(p.$("filePreviewText").children.length,0);
  assert.match(p.$("filePreviewTitle").textContent,/下書き/);
  const query = p.$("previewQuery");
  const body = p.$("filePreviewText");
  query.value = "00:00";
  query.oninput();
  assert.equal(p.$("previewMatches").textContent,"1 / 2 件");
  p.$("previewPrev").click();
  assert.equal(p.$("previewMatches").textContent,"2 / 2 件");
  p.$("previewNext").click();
  assert.equal(p.$("previewMatches").textContent,"1 / 2 件");
  query.onkeydown({key:"Enter",isComposing:true});
  assert.equal(p.$("previewMatches").textContent,"1 / 2 件");
  query.onkeydown({key:"Enter",shiftKey:true,preventDefault(){}});
  assert.equal(p.$("previewMatches").textContent,"2 / 2 件");
  query.value = "<b>会話</b>";
  query.oninput();
  assert.equal(body.querySelector("mark").textContent,query.value);
  assert.equal(body.querySelectorAll("b").length,0);
  assert.equal(body.textContent,text);
  assert.ok(p.$("previewNext").disabled);
  query.value = "";
  query.oninput();
  assert.equal(body.children.length,0);
  assert.equal(body.textContent,text);
  p.$("filePreviewClose").click();
  assert.ok(await until(()=>!p.$("filePreviewText").textContent,1000));
  assert.equal(p.st.putAttempts + p.st.downloads.length,0);
  assert.equal(await fileStore(options.db,s=>s.count()),1);
});
it("利用者が変わった場合は動画のプレビューを開かない",async () => {
  const p = await batchPage();
  p.st.prefix = "other/";
  await click(p,"recording-01.webm","プレビュー");
  assert.equal(p.$("filePreview").open,false);
  assert.match(p.$("rescueStatus").textContent,/元の利用者/);
  assert.equal(p.st.downloads.length,0);
});

async function subtitlePreview() {
  const options = browser();
  await openPage(options);
  const folder = "20261220-135959";
  const key = ["files/",folder,"recording-01.vtt"];
  await fileStore(options.db, files => {
    files.put("別の利用者",["other/",folder,key[2]]);
    files.put("別の会話",["files/","20261219-135959",key[2]]);
    files.put("別の区間",["files/",folder,"recording-02.vtt"]);
    return files.put(new Blob(["movie"],{type:"video/webm"}),["files/",folder,"recording-01.webm"]);
  });
  const p = await openPage(options);
  assert.ok(await until(() => list(p).length===3,1500));
  const video = p.$("filePreviewVideo");
  video.pause = video.load = () => {};
  return {options,p,key,video};
}
it("復元動画に別の利用者・会話・区間の字幕を関連付けない",async () => {
  const {p,video} = await subtitlePreview();
  await click(p,".webm","プレビュー");
  assert.equal(p.$("filePreview").open,true);
  assert.match(p.$("filePreviewCueStatus").textContent,/対応する字幕はありません/);
  assert.equal(video.querySelector("track"),null);
  assert.equal(p.st.putAttempts,0);
  p.$("filePreviewClose").click();
});
it("字幕の確定版を下書きより優先し、閉じた後は検索と字幕を残さない",async () => {
  const {options,p,key,video} = await subtitlePreview();
  const vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n字幕の内容";
  await fileStore(options.db, files => {
    files.put("古い下書き",[...key,0]);
    return files.put({format:"text",text:vtt,bytes:new Blob([vtt]).size},key);
  });
  await click(p,".webm","プレビュー");
  const track = video.querySelector("track");
  assert.equal(track.label,"日本語");
  assert.equal(await p.st.downloads.find(blob=>blob.type==="text/vtt").text(),vtt);
  const cue = {startTime:1,text:"<b>手順Ａ</b>"};
  Object.defineProperty(track,"track",{value:{cues:[cue],activeCues:[cue]}});
  track.onload();
  const button = p.$("filePreviewCues").querySelector("button");
  assert.equal(button.querySelector("b"),null);
  assert.equal(button.getAttribute("aria-current"),"true");
  assert.match(button.textContent,/00:00:01.*手順Ａ/);
  p.$("filePreviewSearch").value = "手順a";
  p.$("filePreviewSearch").oninput();
  assert.equal(button.hidden,false);
  p.$("filePreviewClose").click();
  assert.ok(await until(()=>!video.querySelector("track"),1000));
  assert.equal(p.$("filePreviewSearch").value,"");
  assert.equal(p.$("filePreviewCues").children.length,0);
});
it("別タブで処理中の字幕は読まず、動画のプレビューだけ開く",async () => {
  const {options,p,key,video} = await subtitlePreview();
  await fileStore(options.db,files=>files.put("字幕",key));
  await options.locks.request("tab-coach-pending/"+JSON.stringify(key),async () => {
    await click(p,".webm","プレビュー");
    assert.match(p.$("filePreviewCueStatus").textContent,/使用中/);
    assert.equal(p.$("filePreview").open,true);
    assert.equal(video.querySelector("track"),null);
  });
  p.$("filePreviewClose").click();
});

it("復旧診断で同じ容量の文字起こしの破損を検出し、個別と一括の再送を止める",async()=>{
  const options=browser();
  const original=await record(options);
  await expire(original);
  const keys=await fileStore(options.db,s=>s.getAllKeys());
  const key=keys.find(k=>k[2]==="transcript.md");
  const saved=await fileStore(options.db,s=>s.get(key));
  assert.equal(saved.sha256,createHash("sha256").update(saved.text).digest("hex"));
  const changed={...saved,text:saved.text.replace("保存テスト","破損テスト")};
  assert.equal(Buffer.byteLength(changed.text),saved.bytes);
  await fileStore(options.db,s=>s.put(changed,key));
  const p=await openPage(options);
  assert.ok(await until(()=>list(p).length===3,1500));
  p.$("rescueAll").click();
  await p.$("diagnose").onclick();
  assert.match(p.$("diagnosisStatus").textContent,/一致 2 件.*不一致 1 件/);
  assert.match(list(p).find(li=>li.textContent.includes("transcript.md")).textContent,/チェックサム/);
  assert.equal(chosen(p).length,3);
  assert.deepEqual(await fileStore(options.db,s=>s.getAllKeys()),keys);
  p.window.confirm=()=>true;
  await click(p,".md","プレビュー");
  assert.equal(p.$("filePreview").open,false);
  await click(p,".md","R2に再送信");
  assert.match(p.$("rescueStatus").textContent,/破損/);
  await p.$("rescueSend").onclick();
  assert.equal(p.st.putAttempts+p.st.parts.length,0);
  assert.equal(chosen(p).length,2);
  assert.match(p.$("rescueStatus").textContent,/1件も送信していません.*チェックサム/);
  p.window.confirm=()=>false;
  await click(p,".md","ダウンロード");
  assert.equal(p.st.downloads.length,0);
  p.window.confirm=()=>true;
  await click(p,".md","ダウンロード");
  assert.equal(await p.st.downloads[0].text(),changed.text);
});

it("照合値の欠落した字幕を動画に付けず、旧形式と下書きと未完了動画を区別して診断する",async()=>{
  const options=browser();
  await openPage(options);
  const dir=["files/","20261220-121212"];
  const hash=createHash("sha256").update("x").digest("hex");
  await fileStore(options.db,s=>{
    s.put({format:"text",checksummed:true,text:"x",bytes:1},[...dir,"recording-01.vtt"]);
    s.put({format:"text",checksummed:true,text:"x",bytes:1,sha256:hash},[...dir,"transcript.md",0]);
    s.put("old",[...dir,"recording-02.vtt"]);
    return s.put({blob:new Blob(["x"]),part:1,bytes:1,sha256:[hash]},[...dir,"recording-01.webm",1]);
  });
  const p=await openPage(options);
  assert.ok(await until(()=>list(p).length===4,1500));
  await p.$("diagnose").onclick();
  assert.match(p.$("diagnosisStatus").textContent,/途中保存分のみ一致 2 件.*不一致 1 件.*確認不可 1 件/);
  await click(p,".webm","プレビュー");
  assert.match(p.$("filePreviewCueStatus").textContent,/チェックサム/);
  assert.equal(p.$("filePreviewVideo").querySelector("track"),null);
  p.$("rescueType").value="md";
  p.$("rescueType").onchange();
  await p.$("diagnose").onclick();
  assert.match(p.$("diagnosisStatus").textContent,/1 \/ 1 件/);
  assert.equal(p.$("rescueList").querySelectorAll(".diagnostic").length,1);
});

it("復旧診断を停止しても選択を維持し、ファイルのロックを解放する",async t=>{
  const options=browser();
  const original=await record(options);
  await expire(original);
  const p=await openPage(options);
  assert.ok(await until(()=>list(p).length===3,1500));
  p.$("rescueAll").click();
  const digest=crypto.subtle.digest.bind(crypto.subtle);
  let resume;
  const mock=t.mock.method(crypto.subtle,"digest",async(...args)=>{
    await new Promise(resolve=>{resume=resolve;});
    return digest(...args);
  });
  const job=p.$("diagnose").onclick();
  assert.ok(await until(()=>resume,1000));
  assert.ok(p.$("rescueSend").disabled);
  p.$("diagnoseStop").click();
  resume();
  await job;
  mock.mock.restore();
  assert.match(p.$("diagnosisStatus").textContent,/診断を停止/);
  assert.equal(chosen(p).length,3);
  assert.equal(p.$("rescueSend").disabled,false);
  await p.$("diagnose").onclick();
  assert.match(p.$("diagnosisStatus").textContent,/診断完了.*一致 3 件/);
});

it("文字の照合値を保存できない場合も本文を残し、照合不可として取り出せる",async t=>{
  const options=browser();
  const digest=crypto.subtle.digest.bind(crypto.subtle);
  const mock=t.mock.method(crypto.subtle,"digest",async(algorithm,bytes)=>{
    if(bytes instanceof Uint8Array) throw new Error("unavailable");
    return digest(algorithm,bytes);
  });
  const original=await record(options);
  await expire(original);
  mock.mock.restore();
  const p=await openPage(options);
  assert.ok(await until(()=>list(p).length===3,1500));
  p.$("rescueFilter").value="unverified";
  p.$("rescueFilter").onchange();
  assert.equal(list(p).filter(li=>!li.hidden).length,2);
  const row=list(p).find(li=>li.textContent.includes(".md"));
  assert.equal(row.querySelector("input"),null);
  assert.doesNotMatch(row.textContent,/再送信|プレビュー/);
  p.window.confirm=()=>true;
  await click(p,".md","ダウンロード");
  assert.match(await p.st.downloads[0].text(),/保存テスト/);
});

it("録画したタブから復元一覧で再送する場合も端末の破損を確認し、修復後に再送できる",async()=>{
  const options = browser();
  const p = await record(options);
  await expire(p);
  p.st.offline = false;
  p.window.confirm = () => true;
  const key = (await fileStore(options.db,s=>s.getAllKeys())).find(k=>k[3]===1);
  const part = await fileStore(options.db,s=>s.get(key));
  await fileStore(options.db,s=>s.put({...part,sha256:["invalid"]},key));
  await click(p,".webm","R2に再送信");
  assert.match(p.$("rescueStatus").textContent,/チェックサム.*断片 1/);
  assert.equal(p.st.completed.length,0);
  assert.ok(await fileStore(options.db,s=>s.get(key)));
  await fileStore(options.db,s=>s.put(part,key));
  await click(p,".webm","R2に再送信");
  assert.equal(p.st.completed.length,1);
  assert.equal(await fileStore(options.db,s=>s.get(key)),undefined);
});

for (const damage of ["保存キーのずれ","識別子のない録画の照合値不一致"]) {
  it(damage+"を診断と個別・一括再送で検出する",async()=>{
    const options = browser();
    await openPage(options);
    const key = ["files/","20261220-121212","recording-01.webm"];
    const shifted = damage==="保存キーのずれ";
    const sha256 = [createHash("sha256").update(shifted ? "x" : "y").digest("hex")];
    await fileStore(options.db,files=>{
      files.put({format:"chunks",copyId:shifted ? "movie" : undefined,count:1,bytes:1,checksummed:true},key);
      return files.put({part:1,blob:new Blob(["x"]),sha256},[...key,shifted ? 2 : 1]);
    });
    const p = await openPage(options);
    assert.ok(await until(()=>list(p).length===1,1500));
    p.window.confirm = () => true;
    await p.$("diagnose").onclick();
    const reason = shifted ? /断片 1/ : /チェックサム/;
    assert.match(list(p)[0].querySelector(".diagnostic").textContent,reason);
    await click(p,".webm","プレビュー");
    assert.equal(p.$("filePreview").open,false);
    await click(p,".webm","R2に再送信");
    assert.match(p.$("rescueStatus").textContent,reason);
    p.$("rescueAll").click();
    await p.$("rescueSend").onclick();
    assert.match(p.$("rescueStatus").textContent,reason);
    assert.equal(p.st.parts.length,0);
    assert.ok(await fileStore(options.db,s=>s.get(key)));
  });
}

for (const [label,data,reason] of [
  ["文字データ",{format:"text",text:"abc",bytes:3,copyId:"video"},/保存形式/],
  ["旧形式の文字列","abc",/保存形式/],
  ["空の動画",new Blob([]),/録画が空/],
  ["空の断片",{format:"chunks",count:1,bytes:0,copyId:"video"},/断片が空/]
]) {
  it("録画の保存先に"+label+"がある場合、正常な字幕も含め送信前に停止する",async()=>{
    const options = browser();
    await openPage(options);
    const dir = ["files/","20261220-121212"];
    const key = [...dir,"recording-01.webm"];
    await fileStore(options.db,s=>{
      s.put("WEBVTT",[...dir,"recording-01.vtt"]);
      if (data.format==="chunks") s.put({part:1,blob:new Blob([]),sha256:[]},[...key,1]);
      return s.put(data,key);
    });
    const p = await openPage(options);
    assert.ok(await until(()=>list(p).length===2,1500));
    p.window.confirm = () => true;
    await p.$("diagnose").onclick();
    assert.match(p.$("rescueList").querySelector('[data-result="broken"]').textContent,reason);
    for (const action of ["プレビュー","ダウンロード","R2に再送信"]) {
      await click(p,".webm",action);
      assert.match(p.$("rescueStatus").textContent,reason);
    }
    p.$("rescueAll").click();
    await p.$("rescueSend").onclick();
    assert.match(p.$("rescueStatus").textContent,reason);
    assert.equal(p.st.putAttempts+p.st.parts.length+p.st.completed.length+p.st.downloads.length,0);
    assert.equal(chosen(p).length,1);
    assert.match(chosen(p)[0].textContent,/vtt/);
    assert.ok(await fileStore(options.db,s=>s.get(key)));
    await click(p,".webm","端末から削除");
    assert.equal(await fileStore(options.db,s=>s.get(key)),undefined);
  });
}

it("未完了録画で全断片の照合値が消えても旧形式と誤認せず、警告後に救出できる",async()=>{
  const options = browser();
  const original = await recordingInProgress(options);
  for (let attempt=0; attempt<75; attempt++) {
    if (await fileStore(options.db,s=>s.count())===3) break;
    await sleep(20);
  }
  const keys = await fileStore(options.db,s=>s.getAllKeys());
  assert.equal(keys.length,3);
  for (const key of keys) {
    const part = await fileStore(options.db,s=>s.get(key));
    assert.equal(part.checksummed,true);
    delete part.sha256;
    await fileStore(options.db,s=>s.put(part,key));
  }
  const p = await openPage({...browser(),db:options.db});
  assert.ok(await until(()=>list(p).length===1,1500));
  await p.$("diagnose").onclick();
  assert.match(p.$("rescueList").textContent,/不一致.*チェックサム/);
  await click(p,".webm","プレビュー");
  assert.equal(p.$("filePreview").open,false);
  p.window.confirm = () => false;
  await click(p,".webm","ダウンロード");
  assert.equal(p.st.downloads.length,0);
  p.window.confirm = () => true;
  await click(p,".webm","ダウンロード");
  assert.equal(await p.st.downloads[0].text(),"first-second-third");
  assert.equal(original.st.completed.length,0);
});

it("不正な保存キーと更新情報を除外し、同じ利用者の正常な控えだけを復元する",async()=>{
  const options = browser();
  await openPage(options);
  const dir = ["files/","20261220-121212"];
  const invalid = [
    ["files/"], dir, ["files/",42,"transcript.md"], [...dir,42],
    [...dir,"recording-02.webm",[]], [...dir,"recording-03.vtt",1],
    [...dir,"recording-04.webm"], [...dir,"recording-05.vtt"]
  ];
  await fileStore(options.db,s=>{
    for (const key of invalid.slice(0,-2)) s.put("bad",key);
    s.put({copyId:1n,format:"chunks"},invalid.at(-2));
    s.put({format:"text",text:"bad",updatedAt:1n},invalid.at(-1));
    s.put("別の利用者",["other/",42]);
    return s.put("ok",[...dir,"transcript.md"]);
  });
  const p = await openPage(options);
  assert.ok(await until(()=>list(p).length===1,1200));
  assert.match(p.$("rescueIndexNotice").textContent,/8 件/);
  assert.match(p.$("rescueTotal").textContent,/全 1 件.*2 B/);
  p.window.confirm = () => true;
  p.$("rescueAll").click();
  await p.$("rescueSend").onclick();
  assert.deepEqual(p.st.puts.map(x=>x.body),["ok"]);
  assert.equal(await fileStore(options.db,s=>s.count()),invalid.length+1);
  assert.match(p.$("rescueIndexNotice").textContent,/8 件/);
  for (const key of invalid) await fileStore(options.db,s=>s.delete(key));
  await p.$("rescueRefresh").onclick();
  assert.equal(p.$("rescueIndexNotice").textContent,"");
});

it("未完了録画の断片が null でも正常な控えを一覧表示し、録画の欠損を診断できる",async()=>{
  const options = browser();
  await openPage(options);
  const dir = ["files/","20261220-121212"];
  await fileStore(options.db,s=>{
    s.put(null,[...dir,"recording-01.webm",1]);
    return s.put("ok",[...dir,"transcript.md"]);
  });
  const p = await openPage(options);
  assert.ok(await until(()=>list(p).length===2,1200));
  await p.$("diagnose").onclick();
  assert.match(p.$("rescueList").textContent,/不一致.*断片 1/);
  await click(p,".webm","プレビュー");
  assert.match(p.$("rescueStatus").textContent,/断片 1/);
  await click(p,".md","ダウンロード");
  assert.equal(await p.st.downloads[0].text(),"ok");
});

for (const action of ["R2に再送信","端末から削除"]) {
  it(action+"で同じファイル名の不正な保存キーを巻き込まず、正規の断片と下書きだけを片付ける",async()=>{
    const options = browser();
    await openPage(options);
    const dir = ["files/","20261220-121212"];
    const video = [...dir,"recording-01.webm"];
    const text = [...dir,"transcript.md"];
    const unknown = [[...video,0],[...video,"extra"],[...text,1],[...text,0,1],[...text,[]]];
    await fileStore(options.db,s=>{
      for (const key of unknown) s.put("残す",key);
      s.put({format:"chunks",copyId:"video",count:2,bytes:2},video);
      for (const part of [1,2]) s.put({part,blob:new Blob(["x"])},[...video,part]);
      s.put("旧下書き",[...text,0]);
      return s.put("本文",text);
    });
    const p = await openPage(options);
    assert.ok(await until(()=>list(p).length===2,1500));
    p.window.confirm = () => true;
    await click(p,".webm",action);
    await click(p,".md",action);
    assert.equal(list(p).length,0);
    assert.equal(await fileStore(options.db,s=>s.count()),unknown.length);
    for (const key of unknown) assert.equal(await fileStore(options.db,s=>s.get(key)),"残す");
    assert.match(p.$("rescueIndexNotice").textContent,/5 件/);
    assert.equal(p.st.completed.length,action==="R2に再送信" ? 1 : 0);
    assert.equal(p.st.putAttempts,p.st.completed.length);
  });
}

it("対象外のキーで削除範囲が分かれても、途中で失敗したら全範囲を元に戻す",async t=>{
  const options = browser();
  await openPage(options);
  const key = ["files/","20261220-121212","recording-01.webm"];
  await fileStore(options.db,s=>{
    s.put({format:"chunks",copyId:"video",count:1,bytes:1},key);
    s.put("残す",[...key,0]);
    return s.put({part:1,blob:new Blob(["x"])},[...key,1]);
  });
  const p = await openPage(options);
  assert.ok(await until(()=>list(p).length===1,1500));
  p.window.confirm = () => true;
  const remove = IDBObjectStore.prototype.delete;
  const blocked = t.mock.method(IDBObjectStore.prototype,"delete",function(range) {
    const req = remove.call(this,range);
    if (range.lower?.[3]===1) this.transaction.abort();
    return req;
  });
  await click(p,".webm","R2に再送信");
  blocked.mock.restore();
  assert.equal(p.st.completed.length,1);
  assert.equal(await fileStore(options.db,s=>s.count()),4);
  assert.deepEqual(await fileStore(options.db,s=>s.get([...key,"sent"])),{copyId:"video"});
  const next = await openPage(options);
  assert.ok(await until(()=>list(next)[0]?.dataset.kind==="sent",1500));
  assert.doesNotMatch(list(next)[0].textContent,/再送信/);
  next.window.confirm = () => true;
  await click(next,".webm","端末から削除");
  assert.equal(await fileStore(options.db,s=>s.count()),1);
  assert.equal(await fileStore(options.db,s=>s.get([...key,0])),"残す");
});

it("再送中に同名の控えが別の版に変わっても送信済みにせず削除しない",async()=>{
  const {options,key,text} = await selectionPage();
  const file = [...key,"transcript.md"];
  const p = await openPage(options);
  assert.ok(await until(()=>list(p).length===3,1500));
  p.window.confirm = () => true;
  let release;
  p.st.putHold = new Promise(resolve=>{release=resolve;});
  const running = click(p,".md","R2に再送信");
  try {
    assert.ok(await until(()=>p.st.putAttempts===1,1500));
    await fileStore(options.db,s=>s.put({...text,text:"newest",copyId:"new"},file));
  } finally { release(); }
  await running;
  assert.deepEqual(p.st.puts.map(x=>x.body),["sample"]);
  assert.equal((await fileStore(options.db,s=>s.get(file)))?.copyId,"new");
  assert.equal(await fileStore(options.db,s=>s.get([...file,"sent"])),undefined);
  await click(p,".md","R2に再送信");
  assert.deepEqual(p.st.puts.map(x=>x.body),["sample","newest"]);
});

it("削除失敗で残った旧版の送信記録を同名の新版には適用しない",async t=>{
  const {options,key,text} = await selectionPage();
  const file = [...key,"transcript.md"];
  const p = await openPage(options);
  assert.ok(await until(()=>list(p).length===3,1500));
  p.window.confirm = () => true;
  const blocked = blockFileRemoval(t);
  await click(p,".md","R2に再送信");
  blocked.mock.restore();
  assert.equal(list(p).find(row=>row.textContent.includes(".md")).dataset.kind,"sent");
  await fileStore(options.db,s=>s.put({...text,text:"newest",copyId:"new"},file));
  const next = await openPage(options);
  assert.ok(await until(()=>list(next).length===3,1500));
  assert.equal(list(next).find(row=>row.textContent.includes(".md")).dataset.kind,"ready");
  next.window.confirm = () => true;
  next.$("rescueAll").click();
  await next.$("rescueSend").onclick();
  assert.ok(next.st.puts.some(x=>x.body==="newest"));
  assert.equal(await fileStore(options.db,s=>s.count()),0);
});

for (const failed of [false,true]) {
  it("送信記録の"+(failed?"失敗":"成功")+"直後に差し替わった版は削除せず、タブ内でも再送可能にする",async t=>{
    const {options,key,text} = await selectionPage();
    const file = [...key,"transcript.md"];
    const p = await openPage(options);
    assert.ok(await until(()=>list(p).length===3,1500));
    p.window.confirm = () => true;
    const other = await new Promise((resolve,reject)=>{
      const req = options.db.open("tab-coach-pending",1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    t.after(()=>other.close());
    const put = IDBObjectStore.prototype.put;
    const mock = t.mock.method(IDBObjectStore.prototype,"put",function(value,k) {
      const req = put.call(this,value,k);
      if (k?.[3]==="sent") {
        // 送信記録のトランザクションの直後に、別の接続からの書き込みを予約。
        const tx = other.transaction("files","readwrite");
        put.call(tx.objectStore("files"),{...text,copyId:"new",text:"newest"},file);
        if (failed) this.transaction.abort();
      }
      return req;
    });
    await click(p,".md","R2に再送信");
    mock.mock.restore();
    assert.equal((await fileStore(options.db,s=>s.get(file)))?.copyId,"new");
    assert.equal(list(p).find(row=>row.textContent.includes(".md")).dataset.kind,"ready");
    await click(p,".md","R2に再送信");
    assert.deepEqual(p.st.puts.map(x=>x.body),["sample","newest"]);
  });
}

for (const format of ["本文","動画","分割動画"]) {
  it("旧形式の"+format+"が送信中に同じ容量の別内容に変わったら新版を残す",async()=>{
    const options = browser();
    await openPage(options);
    const text = format==="本文";
    const key = ["files/","20261220-121212",text ? "transcript.md" : "recording-01.webm"];
    const write = value=>fileStore(options.db,s=>{
      if (text) return s.put(value,key);
      if (format==="動画") return s.put(new Blob([value]),key);
      s.put({format:"chunks",bytes:3,count:1},key);
      return s.put({part:1,blob:new Blob([value])},[...key,1]);
    });
    await write("old");
    const p = await openPage(options);
    assert.ok(await until(()=>list(p).length===1,1500));
    p.window.confirm = () => true;
    let release,started;
    const hold = new Promise(resolve=>{release=resolve;});
    p.st[text ? "putHold" : "partHold"] = {then(resolve){started=true;hold.then(resolve);}};
    const batch = format==="分割動画";
    if (batch) p.$("rescueAll").click();
    const running = batch ? p.$("rescueSend").onclick() : click(p,key[2],"R2に再送信");
    try {
      assert.ok(await until(()=>started,1500));
      await write("new");
    } finally { release(); }
    await running;
    assert.equal(p.st.completed.length+p.st.puts.length,1);
    assert.ok(await fileStore(options.db,s=>s.get(key)));
    assert.equal(await fileStore(options.db,s=>s.get([...key,"sent"])),undefined);
    assert.equal(list(p)[0].dataset.kind,"ready");
    assert.match(p.$("rescueStatus").textContent,/送信後.*控え/);
    await click(p,key[2],"ダウンロード");
    assert.equal(await p.st.downloads[0].text(),"new");
  });
}

it("旧形式の動画を送信後に読み取れなくても送信成功を表示し、控えを残す",async t=>{
  const options = browser();
  await openPage(options);
  const key = ["files/","20261220-121212","recording-01.webm"];
  await fileStore(options.db,s=>s.put(new Blob(["movie"]),key));
  const p = await openPage(options);
  assert.ok(await until(()=>list(p).length===1,1500));
  p.window.confirm = () => true;
  const read = Blob.prototype.arrayBuffer;
  t.mock.method(Blob.prototype,"arrayBuffer",function(){
    if (p.st.completed.length) throw new Error("read failed");
    return read.call(this);
  });
  p.$("rescueAll").click();
  await p.$("rescueSend").onclick();
  assert.equal(p.st.completed.length,1);
  assert.match(p.$("rescueStatus").textContent,/1 件の再送信が完了.*送信後.*削除しませんでした/);
  assert.equal(chosen(p).length,0);
  assert.equal(await fileStore(options.db,s=>s.count()),1);
  assert.ok(await fileStore(options.db,s=>s.get(key)));
});

for (const kind of ["下書き","旧形式の下書き","録画の追記","録画の末尾の差し替え"]) {
  it(kind+"を日時だけでは区別できないときも古い一覧から削除しない",async()=>{
    const options = browser();
    await openPage(options);
    const draft = kind.includes("下書き");
    const file = draft ? "transcript.md" : "recording-01.webm";
    const key = ["files/","20261220-121212",file];
    const write = (text,part)=>fileStore(options.db,s=>{
      if (draft) return s.put(kind==="下書き" ? {format:"text",text,updatedAt:123,bytes:3} : text,[...key,0]);
      return s.put({part,blob:new Blob([text]),updatedAt:123,bytes:3*part},[...key,part]);
    });
    await write("old",1);
    const p = await openPage(options);
    assert.ok(await until(()=>list(p).length===1,1500));
    p.window.confirm = () => true;
    const append = kind==="録画の追記";
    await write("new",append ? 2 : 1);
    await p.$("diagnose").onclick();
    const result = list(p)[0].textContent;
    await click(p,file,"端末から削除");
    assert.equal(await fileStore(options.db,s=>s.count()),append ? 2 : 1);
    assert.match(result,/一覧と状態が変わりました/);
    assert.match(p.$("rescueStatus").textContent,/状態が変わりました/);
    await click(p,file,"ダウンロード");
    assert.equal(await p.st.downloads[0].text(),append ? "oldnew" : "new");
    await click(p,file,"端末から削除");
    assert.equal(await fileStore(options.db,s=>s.count()),0);
  });
}

for (const change of ["追記","確定"]) {
  it("未完了録画の削除確認中に"+change+"された場合も書き込み直前に停止する",async t=>{
    const options = browser();
    await openPage(options);
    const key = ["files/","20261220-121212","recording-01.webm"];
    const part = n=>({part:n,blob:new Blob(["a"]),updatedAt:123,bytes:n});
    await fileStore(options.db,s=>s.put(part(1),[...key,1]));
    const p = await openPage(options);
    assert.ok(await until(()=>list(p).length===1,1500));
    p.window.confirm = () => true;
    let changed = false;
    const read = Blob.prototype.arrayBuffer;
    const mock = t.mock.method(Blob.prototype,"arrayBuffer",async function(){
      if (!changed) {
        changed = true;
        await fileStore(options.db,s=>change==="追記" ? s.put(part(2),[...key,2]) :
          s.put({format:"chunks",count:1,bytes:1},key));
      }
      return read.call(this);
    });
    await click(p,".webm","端末から削除");
    mock.mock.restore();
    assert.ok(changed);
    assert.match(p.$("rescueStatus").textContent,/別の版.*削除しませんでした/);
    assert.equal(await fileStore(options.db,s=>s.count()),2);
    await click(p,".webm","ダウンロード");
    assert.equal(await p.st.downloads[0].text(),change==="追記" ? "aa" : "a");
  });
}

for (const change of ["同じ容量の差し替え","照合値ごとの差し替え","欠落"]) {
  it("未完了録画の中間断片の"+change+"を検出し、古い一覧から削除しない",async()=>{
    const options = browser();
    await openPage(options);
    const key = ["files/","20261220-121212","recording-01.webm"];
    const part = (n,value)=>({part:n,bytes:n*3,updatedAt:123,blob:new Blob([value]),
      sha256:change==="照合値ごとの差し替え" ? [createHash("sha256").update(value).digest("hex")] : undefined});
    await fileStore(options.db,s=>{
      s.put(part(1,"one"),[...key,1]);
      s.put(part(2,"old"),[...key,2]);
      return s.put(part(3,"end"),[...key,3]);
    });
    const p = await openPage(options);
    assert.ok(await until(()=>list(p).length===1,1500));
    p.window.confirm = () => true;
    const missing = change==="欠落";
    await fileStore(options.db,s=>missing ? s.delete([...key,2]) : s.put(part(2,"new"),[...key,2]));
    await p.$("diagnose").onclick();
    const result = list(p)[0].textContent;
    await click(p,".webm","端末から削除");
    assert.equal(await fileStore(options.db,s=>s.count()),missing ? 2 : 3);
    assert.match(result,missing ? /不一致.*断片 2/ : /一覧と状態が変わりました/);
    assert.match(p.$("rescueStatus").textContent,/状態が変わりました/);
    if (!missing) {
      await click(p,".webm","ダウンロード");
      assert.equal(await p.st.downloads[0].text(),"onenewend");
    }
    await click(p,".webm","端末から削除");
    assert.equal(await fileStore(options.db,s=>s.count()),0);
  });
}

it("未完了録画の一覧では映像を読み出さず、削除前の全断片照合を途中で止められる",async t=>{
  const options = browser();
  await openPage(options);
  const key = ["files/","20261220-121212","recording-01.webm"];
  await fileStore(options.db,s=>{
    s.put({part:1,blob:new Blob([new Uint8Array(MB)])},[...key,1]);
    return s.put({part:2,blob:new Blob([new Uint8Array(3*MB)])},[...key,2]);
  });
  const read = Blob.prototype.arrayBuffer;
  const sizes = [];
  let p, progress;
  const mock = t.mock.method(Blob.prototype,"arrayBuffer",function(){
    sizes.push(this.size);
    if (sizes.length===5) {
      const panel = p.$("rescueChecks");
      progress = panel.querySelector("progress").value;
      panel.querySelector("button").click();
    }
    return read.call(this);
  });
  p = await openPage(options);
  assert.ok(await until(()=>list(p).length===1,1500));
  assert.equal(sizes.length,0);
  p.window.confirm = () => true;
  await click(p,".webm","端末から削除");
  mock.mock.restore();
  assert.equal(progress,0.5);
  assert.deepEqual(sizes,[MB,MB,MB,MB,MB]);
  assert.match(p.$("rescueStatus").textContent,/照合を停止/);
  assert.equal(await fileStore(options.db,s=>s.count()),2);
  await click(p,".webm","端末から削除");
  assert.equal(await fileStore(options.db,s=>s.count()),0);
});

it("未完了録画の照合中に中間断片のチェックサムが変わると削除直前に停止する",async t=>{
  const options = browser();
  await openPage(options);
  const key = ["files/","20261220-121212","recording-01.webm"];
  const part = (n,text)=>({part:n,blob:new Blob([text]),sha256:[createHash("sha256").update(text).digest("hex")]});
  await fileStore(options.db,s=>{
    s.put(part(1,"a"),[...key,1]);
    s.put(part(2,"b"),[...key,2]);
    return s.put(part(3,"c"),[...key,3]);
  });
  const p = await openPage(options);
  assert.ok(await until(()=>list(p).length===1,1500));
  p.window.confirm = () => true;
  const read = Blob.prototype.arrayBuffer;
  let reads = 0;
  t.mock.method(Blob.prototype,"arrayBuffer",async function(){
    if (++reads===5) await fileStore(options.db,s=>s.put(part(2,"x"),[...key,2]));
    return read.call(this);
  });
  await click(p,".webm","端末から削除");
  assert.match(p.$("rescueStatus").textContent,/別の版.*削除しませんでした/);
  assert.equal(await fileStore(options.db,s=>s.count()),3);
  await click(p,".webm","ダウンロード");
  assert.equal(await p.st.downloads[0].text(),"axc");
});

for (const action of ["プレビュー","ダウンロード"]) {
  for (const kind of ["下書き","未完了録画"]) {
    it("古い一覧の「"+action+"」で別の版の"+kind+"を開かず、再確認後に取り出せる",async()=>{
      const options = browser();
      await openPage(options);
      const draft = kind==="下書き";
      const file = draft ? "transcript.md" : "recording-01.webm";
      const key = ["files/","20261220-121212",file];
      const write = text=>fileStore(options.db,s=>{
        if (draft) return s.put({format:"text",text,bytes:3,updatedAt:123},[...key,0]);
        if (text==="old") {
          s.put({part:1,blob:new Blob(["a"])},[...key,1]);
          s.put({part:3,blob:new Blob(["z"])},[...key,3]);
        }
        return s.put({part:2,blob:new Blob([text])},[...key,2]);
      });
      await write("old");
      const p = await openPage(options);
      assert.ok(await until(()=>list(p).length===1,1500));
      await write("new");
      await click(p,file,action);
      assert.equal(p.$("filePreview").open,false);
      assert.equal(p.st.downloads.length,0);
      assert.match(p.$("rescueStatus").textContent,/状態が変わりました/);
      await click(p,file,"ダウンロード");
      assert.equal(await p.st.downloads[0].text(),draft ? "new" : "anewz");
      assert.equal(p.st.putAttempts+p.st.completed.length,0);
    });
  }
}

for (const action of ["プレビュー","ダウンロード"]) {
  it("未完了録画の"+action+"で一覧との比較後に照合を中断しても開かずに残す",async t=>{
    const options = browser();
    await openPage(options);
    const key = ["files/","20261220-121212","recording-01.webm",1];
    const sha256 = [createHash("sha256").update("ok").digest("hex")];
    await fileStore(options.db,s=>s.put({part:1,blob:new Blob(["ok"]),sha256},key));
    const p = await openPage(options);
    assert.ok(await until(()=>list(p).length===1,1500));
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let progress;
    const mock = t.mock.method(crypto.subtle,"digest",async(...args)=>{
      const panel = p.$("rescueChecks");
      progress = panel.querySelector("progress").value;
      panel.querySelector("button").click();
      return digest(...args);
    });
    await click(p,".webm",action);
    mock.mock.restore();
    assert.equal(progress,0.5);
    assert.match(p.$("rescueStatus").textContent,/照合を停止/);
    assert.equal(p.$("filePreview").open,false);
    assert.equal(p.st.downloads.length,0);
    assert.ok(await fileStore(options.db,s=>s.get(key)));
    await click(p,".webm","ダウンロード");
    assert.equal(await p.st.downloads[0].text(),"ok");
  });
}

it("PC 専用録画は R2 未構成でも本人だけが取り出せて、送信対象にならない", async () => {
  const opts={...browser(),userId:"alice",prefix:null,r2:false,folder:true,rec:true};
  const p=await openPage(opts);
  assert.equal(p.$("keepLocalRecording").checked,false);
  p.$("keepLocalRecording").click();
  await p.start();
  p.st.folderWriteFails=true;
  p.st.recorders[0].emit(321);
  await p.finish();
  assert.ok(await until(()=>list(p).length===1,1500));
  const other=await openPage({...opts,userId:"bob"});
  const same=await openPage(opts);
  assert.ok(await until(()=>list(same).length===1,1500));
  assert.equal(list(other).length,0);
  assert.match(list(same)[0].textContent,/PC用/);
  assert.doesNotMatch(list(same)[0].textContent,/再送信/);
  assert.equal(list(same)[0].querySelector("input"),null);
  await click(same,".webm","ダウンロード");
  assert.equal(same.st.downloads.at(-1).size,321);
  same.window.confirm=()=>true;
  await click(same,".webm","端末から削除");
  assert.equal(list(same).length,0);
});
it("PC 専用録画はフォルダに保存できた場合に控えを消す",async()=>{
  const opts={...browser(),userId:"alice",prefix:null,r2:false,folder:true,rec:true};
  const p=await openPage(opts);
  p.$("keepLocalRecording").click();
  await p.start();
  p.st.recorders[0].emit(100);
  const other=await openPage(opts);
  assert.ok(await until(()=>list(other).length===1,1500));
  assert.match(list(other)[0].textContent,/未完了/);
  await p.finish();
  await other.$("rescueRefresh").onclick();
  assert.equal(list(other).length,0);
});

it("PC保存後も同じタブで一括再送した録画・字幕・本文のエラーと再送ボタンが消える",async()=>{
  const p=await record({...browser(),folder:true});
  await expire(p);
  p.st.offline=false;
  p.window.confirm=()=>true;
  const result=p.$("resultFiles");
  assert.ok(await until(()=>result.querySelectorAll("button").length===3,1500));
  p.$("rescueAll").click();
  await p.$("rescueSend").onclick();
  assert.equal(result.querySelectorAll("button").length,0);
  assert.doesNotMatch(result.textContent,/保存エラー/);
  assert.equal(result.textContent.match(/R2　保存済み/g)?.length,3);
  assert.equal(list(p).length,0);
});

it("端末の控えを選んだときだけ永続化を要求する。拒否や例外でも選択は維持",async()=>{
  for(const [id,mode,expected] of [
    ["keepPending",true,/保護されています/],["keepLocalRecording",false,/許可されません/],
    ["keepPending","error",/確認できません/],["keepPending",null,/要求できません/]
  ]){
    let requests=0;
    const storage=mode===null?undefined:{async persist(){
      requests++;
      if(mode==="error") throw new Error();
      return mode;
    }};
    const p=await openPage({...browser(),storage,userId:"test",folder:true,r2:id==="keepPending"});
    assert.equal(requests,0);
    p.$(id).click();
    await sleep(15);
    assert.equal(requests,mode===null?0:1);
    assert.match(p.$("persistStatus").textContent,expected);
    assert.ok(p.$(id).checked);
    p.$(id).click();
    assert.equal(p.$("persistStatus").textContent,"");
  }
});
