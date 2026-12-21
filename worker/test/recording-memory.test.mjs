import assert from "node:assert/strict";
import { test } from "node:test";
import { MB, openPage, sleep, until } from "./fake-browser.mjs";

const emit = (p,blob) => p.st.recorders.at(-1).ondataavailable({data:blob});
const retained = p => Number(/保持量 ([\d.]+)/.exec(p.$("queueInfo").textContent)[1]);

test("PC録画を約96MiBごとに確定し、長時間の録画で前の控えを抱え続けない",async () => {
  const p = await openPage({rec:true,folder:true,r2:false});
  await p.start();
  // 同じ Blob を参照し、試験で数百 MiB の実データを確保しない。
  const chunk = new Blob([new Uint8Array(4*MB)]);
  for (let segment=1;segment<=3;segment++) {
    for (let n=0;n<23;n++) emit(p,chunk);
    assert.equal(p.st.recorders.length,segment);
    assert.equal(retained(p),92);
    emit(p,chunk);
    assert.ok(await until(()=>p.st.recorders.length===segment+1 && retained(p)===0,1500));
    const file = p.st.closedFiles.find(name=>name.endsWith("recording-0"+segment+".webm"));
    assert.equal(p.st.files[file].length,24);
  }
  await p.finish();
  assert.equal(p.asksBeforeClose(),false);
});

test("分割なし・メモリ節約オフでは96MiBで分割しない", async () => {
  for (const setting of ["split","compactRecording"]) {
    const p = await openPage({rec:true,folder:true,r2:false});
    if (setting === "split") p.$(setting).value = "0";
    else p.$(setting).checked = false;
    p.$(setting).dispatchEvent(new p.window.Event("change"));
    assert.equal(p.$("compactRecording").disabled,setting==="split");
    await p.start();
    emit(p,{size:96*MB});
    await sleep(40);
    assert.equal(p.st.recorders.length,1);
    assert.equal(retained(p),96);
    await p.finish();
    assert.equal(retained(p),0);
  }
});

test("R2復旧後は送信パートだけを合成し、断片の境界をまたいでも全バイトを順番どおり送る",async () => {
  const merged = [],sent = [];
  class ObservedBlob extends Blob {
    constructor(parts,options) {
      super(parts,options);
      merged.push(this.size);
    }
  }
  const p = await openPage({rec:true,BlobClass:ObservedBlob});
  const hold = Promise.withResolvers();
  p.st.createHold = hold.promise;
  p.st.inspectPart = body=>sent.push(body);
  await p.start();
  const chunks = [3*MB+1,2*MB,12*MB-2,MB+1].map((size,i)=>new Blob([new Uint8Array(size).fill(i+1)]));
  for (const chunk of chunks) emit(p,chunk);
  assert.equal(retained(p),18);
  hold.resolve();
  assert.ok(await until(()=>sent.length===2,1000));
  assert.equal(retained(p),18,"R2の完了確認までは控えを残す");
  await p.finish();
  assert.deepEqual(sent.map(b=>b.size),[8*MB,8*MB,2*MB]);
  assert.ok(Math.max(...merged)<=8*MB);
  assert.equal(Buffer.compare(Buffer.from(await new Blob(sent).arrayBuffer()),Buffer.from(await new Blob(chunks).arrayBuffer())),0);
  assert.equal(retained(p),0);
});

test("R2の動画確定後は字幕が未送信でも控えを解放し、離脱確認は続ける",async () => {
  const p = await openPage({rec:true});
  const hold = Promise.withResolvers();
  p.st.putHold = hold.promise;
  await p.start();
  p.say("字幕");
  emit(p,new Blob([new Uint8Array(2*MB)]));
  await p.finish();
  assert.ok(await until(()=>p.st.completed.length===1,1000));
  assert.equal(retained(p),0);
  assert.equal(p.asksBeforeClose(),true);
  hold.resolve();
  assert.ok(await until(()=>!p.asksBeforeClose(),1500));
});

test("R2が一部しか確定しなければ未送信部分を含む動画全体を保持する",async () => {
  const p = await openPage({rec:true,patience:10});
  p.st.partFails = part=>part===2;
  await p.start();
  const blob = new Blob([new Uint8Array(17*MB)]);
  emit(p,blob);
  assert.ok(await until(()=>p.$("savedList").querySelector("button"),5000));
  assert.equal(p.st.completed[0].parts,1);
  assert.equal(retained(p),17);
  p.$("savedList").querySelector("button").click();
  assert.equal(p.st.downloads.at(-1).size,blob.size);
  assert.equal(retained(p),0);
  await p.finish();
});

test("R2で約96MiBを分割しても動画・字幕の番号と保存容量がそろう",async () => {
  const p = await openPage({rec:true});
  await p.start();
  const part = new Blob([new Uint8Array(8*MB)]);
  for (let n=1;n<=12;n++) {
    emit(p,part);
    assert.ok(await until(()=>p.st.parts.length===n,1200));
  }
  assert.ok(await until(()=>p.st.completed.length===1 && retained(p)===0,1200));
  assert.equal(p.st.recorders[1].state,"recording");
  emit(p,new Blob(["last"]));
  await p.finish();
  assert.ok(await until(()=>p.st.completed.length===2,1200));
  assert.deepEqual(p.st.completed.map(x=>x.parts),[12,1]);
  assert.deepEqual(p.st.puts.filter(x=>x.name.endsWith(".vtt")).map(x=>x.name.split("/").at(-1)),["recording-01.vtt","recording-02.vtt"]);
  assert.equal(p.st.parts.reduce((sum,x)=>sum+x.size,0),96*MB+4);
});

test("R2の開始が遅れているときは容量節約のための分割を重ねず、復旧後に再開する",async () => {
  const p = await openPage({rec:true});
  const hold = Promise.withResolvers();
  p.st.createHold = hold.promise;
  await p.start();
  const part = new Blob([new Uint8Array(8*MB)]);
  for (let n=0;n<12;n++) emit(p,part);
  await sleep(20);
  assert.equal(p.st.recorders.length,1);
  assert.equal(retained(p),96);
  hold.resolve();
  assert.ok(await until(()=>p.st.parts.length===12,1200));
  emit(p,new Blob(["end"]));
  assert.ok(await until(()=>p.st.recorders.length===2 && p.st.completed.length===1,1200));
  assert.equal(p.st.completed[0].parts,13);
  await p.finish();
});

test("短い録画でも未送信分と解放済みのゼロを区別する", async () => {
  const p = await openPage({rec:true});
  await p.start();
  emit(p,new Blob(["short"]));
  assert.match(p.$("queueInfo").textContent,/R2送信待ち <0\.1 MiB ・ 録画の保持量 <0\.1/);
  await p.finish();
  assert.equal(retained(p),0);
});
