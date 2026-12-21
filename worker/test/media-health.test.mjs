import assert from "node:assert/strict";
import {test} from "node:test";
import {createRenderPacer} from "../../public/video-overlay.mjs";
import {createDeviceTests,createSilenceMonitor,createRecordingMonitor} from "../../public/media-health.mjs";
import {openPage,MB} from "./fake-browser.mjs";

test("合成が遅い状態が続いた場合だけ描画を減らし、安定後に段階的に戻す",()=>{
  const pace=createRenderPacer();
  const sample=(n,cost,gap)=>{for(let i=0;i<n;i++) pace.sample(cost,gap);};
  sample(7,45,80);
  assert.equal(pace.fps,15);
  pace.reset();
  sample(8,2,120);
  assert.equal(pace.fps,10);
  sample(8,45,110);
  assert.equal(pace.fps,5);
  sample(59,4,200);
  assert.equal(pace.fps,5);
  sample(1,4,200);
  assert.equal(pace.fps,10);
  sample(60,4,100);
  assert.equal(pace.fps,15);
});

test("無音が20秒続いた場合だけ通知し、ミュート・音声復帰・休止でリセットする",()=>{
  const out={textContent:""};
  const sample=createSilenceMonitor(out);
  for(let i=0;i<20;i++) sample(i*1000,true,0);
  assert.equal(out.textContent,"");
  sample(20000,true,0);
  assert.match(out.textContent,/無音/);
  sample(21000,true,.1);
  assert.equal(out.textContent,"");
  for(let i=22;i<=45;i++) sample(i*1000,false,0);
  sample(46000,true,0);
  sample(120000,true,0);
  assert.equal(out.textContent,"");
});

test("録画の実測値から10分の増加量を表示し、端末の控えとメモリの警告を区別する",async()=>{
  let now=0,checks=0;
  const fields={recordEstimate:{},spaceWarning:{}};
  const monitor=createRecordingMonitor({Date:{now:()=>now},navigator:{storage:{estimate:async()=>{
    checks++;
    return {usage:90*MB,quota:100*MB};
  }}}},id=>fields[id],400*MB);
  const r={r2:{},session:{keepPending:true},startedAt:0,bytes:MB};
  monitor(r,0);
  await Promise.resolve();
  now=10000;
  monitor(r,320*MB);
  assert.match(fields.recordEstimate.textContent,/次の10分 約 60.0 MiB.*残り約 10 MiB/);
  assert.match(fields.spaceWarning.textContent,/メモリ.*一時保存/);
  assert.equal(checks,1);
  monitor({session:{keepPending:false},startedAt:0,bytes:MB},0);
  assert.equal(checks,1);
  assert.equal(fields.spaceWarning.textContent,"");
  monitor(null,0);
  assert.equal(fields.recordEstimate.hidden,true);
});

test("通話前のマイク取得が中止後に完了してもトラックを解放する",async()=>{
  const elements={stop:{disabled:true},testMic:{},testCamera:{},testLevel:{},testMessage:{}};
  const input=Promise.withResolvers();
  let closed=0, stopped=0;
  const browser={window:Object.assign(new EventTarget(),{clearInterval,clearTimeout}),
    AudioContext:class {async close(){closed++;}}};
  const cancel=createDeviceTests(browser,id=>elements[id],{lock(){},acquire:()=>input.promise},{cancelPreview(){}});
  const test=elements.testMic.onclick();
  cancel();
  input.resolve({getTracks:()=>[{stop(){stopped++;}}]});
  await test;
  assert.equal(closed,1);
  assert.equal(stopped,1);
});

test("復帰時に終了イベントの届かなかったマイクと共有元を確認し、自動再取得しない",async()=>{
  const page=await openPage();
  await page.start();
  try {
    page.st.mics[0].stop();
    page.st.screenTracks[0].stop();
    page.window.dispatchEvent(new page.window.Event("pageshow"));
    assert.ok(!page.$("fixMic").classList.contains("hidden"));
    assert.equal(page.$("preview").srcObject,null);
    assert.equal(page.st.screenTracks.length,1);
    assert.equal(page.st.mics.length,1);
  } finally {await page.finish();}
});
