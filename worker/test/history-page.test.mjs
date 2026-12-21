import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import * as core from "../../public/history-core.mjs";
import { until } from "./fake-browser.mjs";

test("履歴画面で案件の変更、字幕シーク、画像の追加、手順書の保存と検索を行う", async () => {
  const w = new Window({url:"https://coach.test/history"});
  const document = w.document;
  const read = name => readFileSync(new URL("../../public/"+name,import.meta.url),"utf8");
  document.write(read("history.html").replace(/<link .*?>|<script.*?<\/script>/g,""));
  const $ = id => document.getElementById(id);
  const movie = $("movie");
  for (const [key,value] of Object.entries({videoWidth:800,videoHeight:600,readyState:3,seeking:false,play:async()=>{},pause:()=>{},load:()=>{}})) {
    Object.defineProperty(movie,key,{value});
  }
  w.HTMLCanvasElement.prototype.getContext = ()=>({drawImage(){}});
  w.HTMLCanvasElement.prototype.toDataURL = ()=>"data:image/jpeg;base64,AAAA";
  const dir = "20261220-121314/";
  const files = { "recording-01.webm":"video", "recording-01.vtt":"WEBVTT\n\n1\n00:00:05.000 --> 00:00:08.000\n設定を開く", "transcript.md":"設定の確認" };
  const requests = [];
  const fetch = async(path,init) => {
    const url = new URL(path,"https://coach.test");
    const name = url.searchParams.get("name")?.slice(dir.length);
    switch (url.pathname) {
      case "/api/config": return Response.json({store:true,storePrefix:"mine/"});
      case "/api/history": return Response.json({files:Object.keys(files).map(key=>({name:dir+key,etag:"v1"}))});
      case "/api/history/file": return new Response(files[name]);
      case "/api/store/put":
        files[name] = init.body;
        return Response.json({ok:true,etag:"v2",key:"mine/"+dir+name,size:Buffer.byteLength(init.body)});
      case "/api/history/ai":
        requests.push(JSON.parse(init.body));
        return Response.json({answer:requests.at(-1).kind==="manual"?"# 設定方法\n[画像1]":"設定を開く [1]"});
      default: throw new Error(path);
    }
  };
  function Option(label,value) { const el = document.createElement("option"); el.textContent=label; el.value=value; return el; }
  const globals = {...core, window:w,document,fetch,Option,Image:w.Image,confirm:()=>true};
  new Function(...Object.keys(globals), read("history.js").replace(/^import .*$/m,""))(...Object.values(globals));
  await $("cloud").onclick();
  assert.ok(await until(()=>$("cues").querySelector("button"),1000),$("message").textContent || $("notice").textContent);
  $("cues").querySelector("button").click();
  assert.equal(movie.currentTime,5);
  $("project").value = "研修";
  await $("assign").onclick();
  assert.equal(JSON.parse(files["project.json"]).project,"研修");
  await $("capture").onclick();
  assert.equal($("shots").querySelectorAll("img").length,1);
  const caption = $("shots").querySelector("input");
  const generating = $("generate").onclick();
  caption.value = "生成中に変更した画像の説明";
  caption.oninput();
  await generating;
  assert.equal($("manual").value,"");
  assert.match($("manualStatus").textContent,/上書きしません/);
  w.showDirectoryPicker = async () => { throw new DOMException("cancel","AbortError"); };
  await $("local").onclick();
  assert.equal($("shots").querySelectorAll("img").length,1);
  assert.equal($("shots").querySelector("input").value,"生成中に変更した画像の説明");
  await $("generate").onclick();
  await $("save").onclick();
  assert.match(files["manual.md"],/設定方法/);
  $("question").value = "設定は？";
  await $("ask").onclick();
  assert.match($("answer").textContent,/設定を開く/);
  assert.equal(requests.length,3);
  assert.doesNotMatch(JSON.stringify(requests),/data:image/);
  await w.happyDOM.close();
});

test("PCの親フォルダから記録を開き、案件・日記を表示し、案件ごとに絞り込む", async () => {
  const w = new Window({url:"https://coach.test/history"});
  const document = w.document;
  const read = name => readFileSync(new URL("../../public/"+name,import.meta.url),"utf8");
  document.write(read("history.html").replace(/<link .*?>|<script.*?<\/script>/g,""));
  const $ = id => document.getElementById(id);
  const directory = (name, files) => ({kind:"directory",name, async *values(){yield* files;}});
  const file = (name, text) => ({kind:"file",name, getFile:async () => new Blob([text])});
  w.showDirectoryPicker = async () => directory("親",["案件A","案件B"].map((project,i) =>
    directory("20261220-11111"+i,[file("project.json",JSON.stringify({project})),file("diary.md",project+"の記録")])));
  function Option(label,value) { const el = document.createElement("option"); el.textContent=label; el.value=value; return el; }
  const globals = {...core, window:w,document,fetch:()=>assert.fail("PCの読み込みで送信しない"),Option};
  new Function(...Object.keys(globals), read("history.js").replace(/^import .*$/m,""))(...Object.values(globals));
  await $("local").onclick();
  assert.equal($("list").children.length,2);
  $("filter").value="+案件A";
  $("filter").onchange();
  assert.equal($("list").children.length,1);
  assert.equal($("diary").textContent,"案件Aの記録");
  $("keyword").value="該当しない語句";
  await $("keyword").oninput();
  assert.ok($("detail").hidden && !$("noMatches").hidden);
  $("showAll").click();
  assert.ok(!$("detail").hidden && $("noMatches").hidden && $("clearFilters").hidden);
  assert.equal($("list").children.length,2);
  assert.equal($("keyword").value,"");
  await w.happyDOM.close();
});

test("読めない記録に印を付けて残りを表示し、読めなかったファイルを上書きしない", async () => {
  const w = new Window({url:"https://coach.test/history"});
  const document = w.document;
  const read = name => readFileSync(new URL("../../public/"+name,import.meta.url),"utf8");
  document.write(read("history.html").replace(/<link .*?>|<script.*?<\/script>/g,""));
  const $ = id => document.getElementById(id);
  const file = (name, text) => ({kind:"file",name, getFile:async () => { if (text === null) throw new Error("読めません"); return new Blob([text]); }});
  const directory = (name, files) => ({kind:"directory",name, async *values(){ if (!files) throw new Error("開けません"); yield* files; },
    getFileHandle:() => assert.fail("上書きしてはいけない")});
  w.showDirectoryPicker = async () => directory("親",[
    directory("20261220-111110",[file("transcript.md","保存エラーの話")]),
    directory("20261220-111111",[file("diary.md","読める日記"),file("manual.md",null)]),
    directory("20261220-111112",null)]);
  const asked = [], sent = [];
  let agree = false;
  function Option(label,value) { const el = document.createElement("option"); el.textContent=label; el.value=value; return el; }
  const fetch = async (_, init) => { sent.push(JSON.parse(init.body)); return Response.json({answer:"回答 [1]"}); };
  const globals = {...core, window:w,document,fetch,Option,confirm:text => { asked.push(text); return agree; }};
  new Function(...Object.keys(globals), read("history.js").replace(/^import .*$/m,""))(...Object.values(globals));
  await $("local").onclick();
  const rows = [...$("list").children];
  assert.deepEqual(rows.map(r => r.textContent.includes("⚠")),[true,true,false]);
  assert.match($("notice").textContent,/2件は読み込めない/);
  rows[1].click();
  assert.equal($("diary").textContent,"読める日記");
  $("manual").value = "新しい本文";
  $("manual").oninput();
  await $("save").onclick();
  assert.match($("manualStatus").textContent,/上書きしません/);
  // 一致しなければ聞かずに終わり、一致しても断られたら送らない
  $("question").value = "出張の精算";
  await $("ask").onclick();
  assert.match($("answer").textContent,/送信していません/);
  assert.equal(asked.length,0);
  $("question").value = "保存エラー";
  await $("ask").onclick();
  assert.match(asked[0],/次の1件[\s\S]+2026\/12\/20 11:11:10/);
  assert.equal(sent.length,0);
  agree = true;
  await $("ask").onclick();
  assert.equal(sent.length,1);
  assert.doesNotMatch(sent[0].material,/読める日記/);
  await w.happyDOM.close();
});
