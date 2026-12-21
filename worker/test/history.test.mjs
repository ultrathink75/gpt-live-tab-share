import { folders } from "./folders-fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { accessEnv, accessHeaders } from "./access-fixture.mjs";
import worker from "../src/index.ts";
import { parseVtt, manualHtml, rank } from "../../public/history-core.mjs";

const objects = new Map();
const metadata = new Map();
let serial = 0;
const STORE = {
  async put(key, body, {onlyIf,customMetadata}={}) {
    if (onlyIf?.etagMatches && metadata.get(key)?.etag !== onlyIf.etagMatches) return null;
    if (onlyIf?.etagDoesNotMatch === "*" && objects.has(key)) return null;
    objects.set(key, typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body));
    metadata.set(key,{etag:"v"+(++serial),customMetadata,uploaded:new Date()});
    return this.head(key);
  },
  async list({prefix}) {
    return { objects: await Promise.all([...objects.keys()].filter(k => k.startsWith(prefix)).sort().map(key => this.head(key))), truncated:false };
  },
  async delete(keys) { for (const key of [keys].flat()) { objects.delete(key); metadata.delete(key); } },
  async head(key) { return objects.has(key) ? {key,size:objects.get(key).length, etag:"original",...metadata.get(key)} : null; },
  async get(key,{range,onlyIf}={}) {
    const meta = await STORE.head(key);
    if (!meta || (onlyIf && meta.etag !== onlyIf.etagMatches)) return meta;
    const data = objects.get(key);
    return {...meta,arrayBuffer:async()=>data.slice().buffer,body:range ? data.slice(range.offset,range.offset + range.length) : data};
  },
};
async function call(path, {sub="owner", body, range, env, prefix, version} = {}) {
  const headers = {Origin:"https://coach.test",...accessHeaders({sub})};
  if (body && (path.startsWith("store/") || path.startsWith("history/"))) {
    headers["X-Store-Prefix"] = encodeURIComponent(prefix ?? (await (await call("config", {sub})).json()).storePrefix);
  }
  if (prefix !== undefined) headers["X-Store-Prefix"] = encodeURIComponent(prefix);
  if (version) headers["X-File-Version"] = version;
  if (range) headers.Range = range;
  return worker.fetch(new Request("https://coach.test/api/" + path, {
    method:body ? "POST":"GET", headers, body,
  }), {...accessEnv,STORE,FOLDERS:folders(env?.STORE ?? STORE),...env});
}
test("R2 の読み書きと一覧が本人に限定され、以前の共有キーも列挙されない", async () => {
  const name = "20261220-111111/transcript.md";
  objects.set("live-tab-share/"+name, new Uint8Array([1]));
  assert.equal((await call("history",{sub:""})).status,403);
  const put = await (await call("store/put?name="+name,{body:"記録"})).json();
  const config = await (await call("config")).json();
  assert.equal(put.key,config.storePrefix + name);
  assert.deepEqual((await (await call("history")).json()).files,[{name,size:6,etag:put.etag}]);
  assert.deepEqual((await (await call("history",{sub:"other"})).json()).files,[]);
  assert.equal((await call("history/file?name="+name,{sub:"other"})).status,404);
  assert.equal(await (await call("history/file?name="+name)).text(),"記録");
  assert.equal((await call("history/file?name=../other")).status,400);
});

test("R2 の削除は、本人の指定した会話の指定したファイルだけに限る", async () => {
  const folder = "20261220-222222", other = "20261220-222223";
  for (const sub of ["owner","other"]) for (const dir of [folder,other]) for (const file of ["diary.md","recording-01.webm"]) {
    const {storePrefix} = await (await call("config",{sub})).json();
    objects.set(storePrefix+dir+"/"+file,new Uint8Array([1]));
  }
  const before = objects.size;
  const remove = body => call("history/delete",{body:JSON.stringify(body)});
  for (const body of [{},{folder},{folder,files:[]},{folder:"",files:["diary.md"]},{folder:"../x",files:["diary.md"]},{folder,files:["diary.md","../"+other+"/diary.md"]},{folder,files:["diary.md",1]}]) {
    assert.equal((await remove(body)).status,400);
  }
  assert.equal((await call("history/delete")).status,405);
  const cross = new Request("https://coach.test/api/history/delete",{method:"POST",headers:{...accessHeaders({sub:"owner"}),Origin:"https://other.test"},body:JSON.stringify({folder,files:["diary.md"]})});
  assert.equal((await worker.fetch(cross,{...accessEnv,STORE})).status,403);
  assert.equal(objects.size,before);
  const files = ["diary.md","recording-01.webm"].map(name=>({name,etag:"original"}));
  assert.equal((await remove({folder,files:files.slice(1),version:null})).status,409);
  const payload = {folder,files,version:null};
  assert.equal((await remove(payload)).status,200);
  assert.equal(objects.size,before+1);
  assert.equal((await remove(payload)).status,409);
  const list = async (trash=false) => (await call("history?folder="+folder+(trash?"&trash=1":""))).json();
  assert.equal((await list()).files.length,0);
  const trash = await list(true);
  assert.equal(trash.files.length,2);
  const version = trash.states[0].version;
  assert.equal((await call("history/file?name="+folder+"/diary.md")).status,404);
  assert.equal((await call("history/file?name="+folder+"/diary.md",{sub:"other"})).status,200);
  const refused = await call("store/put?name="+folder+"/diary.md",{body:"changed"});
  assert.equal(refused.status,409);
  assert.equal((await refused.json()).code,"FOLDER_TRASHED");
  const restore = {body:JSON.stringify({folder,version})};
  assert.equal((await call("history/restore",{...restore,sub:"other"})).status,409);
  assert.equal((await call("history/restore",restore)).status,200);
  assert.equal((await list()).files.length,2);
  assert.equal((await remove({...payload,version:(await list()).states[0].version})).status,200);
  const purge = (version,files) => call("history/purge",{body:JSON.stringify({folder,version,files})});
  assert.equal((await purge(version,files)).status,409);
  const latest = (await list(true)).states[0].version;
  assert.equal((await purge(latest,[{name:"diary.md",etag:"stale"},files[1]])).status,409);
  assert.equal((await purge(latest,files)).status,200);
  assert.equal(objects.size,before-2);
  assert.equal((await list(true)).files.length,0);
  assert.equal((await call("history/file?name="+other+"/diary.md")).status,200);
});

test("動画のシークで指定範囲だけ返し、末尾と範囲外を処理する",async () => {
  const name = "20261220-111111/recording-01.webm";
  const config = await (await call("config")).json();
  objects.set(config.storePrefix + name, new TextEncoder().encode("0123456789"));
  const get = range => call("history/file?name="+name,{range});
  const result = await get("bytes=2-4");
  assert.equal(result.status,206);
  assert.equal(result.headers.get("Content-Range"),"bytes 2-4/10");
  assert.equal(await result.text(),"234");
  assert.equal(await (await get("bytes=-3")).text(),"789");
  assert.equal(await (await get("bytes=7-")).text(),"789");
  assert.equal((await get("bytes=12-")).status,416);
});

test("履歴のAIは指定されたテキストだけを渡し、検索と手順書を区別する",async () => {
  let sent;
  const env = {OPENAI:{fetch:async (_,init) => {
    sent = JSON.parse(init.body);
    return Response.json({output:[{content:[{type:"output_text",text:"回答"}]}]});
  }}};
  for (const [kind,template,expected] of [
    ["manual","standard",/手順書/],["manual","checklist",/チェックリスト/],["manual","trouble",/トラブル対応/],
    ["search",undefined,/記録番号/],["daily",undefined,/日報/],["weekly",undefined,/週報/]
  ]) {
    const result = await call("history/ai",{env,body:JSON.stringify({kind,template,question:"質問",material:"特定の記録",image:"送らない"})});
    assert.equal((await result.json()).answer,"回答");
    assert.match(sent.instructions,expected);
    assert.equal(sent.store,false);
    assert.doesNotMatch(sent.input,/送らない/);
  }
  for (const body of [{},{kind:"manual",template:"unknown",material:"記録"}])
    assert.equal((await call("history/ai",{env,body:JSON.stringify(body)})).status,400);
});
test("WebVTTの時間・改行を保持し、字幕クリック用の秒数を返す",()=>{
  assert.deepEqual(parseVtt("WEBVTT\r\n\r\n1\r\n01:02:03.500 --> 01:02:05.000\r\n話者\r\n内容\r\n"),[
    {time:"01:02:03",start:3723.5,end:3725,text:"話者\n内容"}]);
});
test("手順書は画像を指定位置に埋め込み、本文と画像説明をエスケープする",()=>{
  const html = manualHtml("作業","手順1\n[画像1]\n手順2<script>",[{marker:"[画像1]",label:"<img>",data:"data:image/jpeg;base64,AAAA"}]);
  assert.match(html,/手順1[\s\S]+<figure>[\s\S]+手順2/);
  assert.doesNotMatch(html,/<script>|<img>/);
  assert.match(html,/&lt;img&gt;/);
});
test("日本語の質問で関連する記録の抜粋を優先する",()=>{
  const items = [{diary:"作業日記"}, {transcript:"あ".repeat(12000)+"通信障害を解消"}];
  const results = rank(items,"通信障害はどう直した？");
  assert.equal(results[0].item,items[1]);
  assert.match(results[0].text,/通信障害/);
});
test("質問と一致しない記録は、件数が少なくても送る対象に入れない",()=>{
  const items = ["保存エラーを解決した","前回、給与をどう相談したか","健康診断を予約した","Save error を直した"].map(transcript => ({transcript}));
  const picked = q => rank(items,q).map(r => items.indexOf(r.item));
  assert.deepEqual(picked("前回、保存エラーをどう解決した？"),[0]);
  assert.deepEqual(picked("error の直し方"),[3]);
  assert.deepEqual(picked("出張の精算"),[]);
  assert.deepEqual(picked("どうした？"),[1]);
  assert.deepEqual(picked("？"),[]);
});

test("削除前後の照合は指定フォルダ内のファイルだけを返す", async () => {
  const folder = "20261220-333333";
  const put = await (await call("store/put?name="+folder+"/manual.md", {body:"test"})).json();
  const response = await call("history?folder="+folder);
  assert.deepEqual((await response.json()).files,[{name:folder+"/manual.md",size:4,etag:put.etag}]);
  assert.equal((await call("history?folder=../")).status,400);
});

test("保存と削除はページを開いた利用者と現在の利用者が違えば拒否する", async () => {
  const prefix = (await (await call("config",{sub:"other"})).json()).storePrefix;
  const before = objects.size;
  for (const path of ["history","history/file?name=20261220-123456/manual.md"]) {
    const result = await call(path,{prefix});
    assert.equal(result.status,409);
    assert.equal((await result.json()).code,"STORE_CHANGED");
  }
  assert.equal((await call("store/put?name=20261220-123456/manual.md",{prefix, body:"手順"})).status,409);
  assert.equal((await call("history/delete",{prefix,body:JSON.stringify({folder:"20261220-123456",files:["manual.md"]})})).status,409);
  assert.equal(objects.size,before);
});

test("手順書と案件名の同時作成・同じ容量の更新競合を拒否する",async () => {
  for (const base of ["manual.md","project.json"]) {
    const name = "20261220-155500/"+base;
    const save = (body,version) => call("store/put?name="+name,{body,version});
    const first = await (await save("abc","new")).json();
    assert.ok(first.etag);
    if (base==="project.json") assert.equal((await (await save("abc")).json()).etag,first.etag);
    assert.equal((await save("xyz","new")).status,409);
    assert.equal((await save("xyz")).status,409);
    const next = await (await save("def",first.etag)).json();
    assert.notEqual(next.etag,first.etag);
    assert.equal((await save("ghi",first.etag)).status,409);
    assert.equal((await call("history/file?name="+name+"&version="+first.etag)).status,409);
    const actual = await call("history/file?name="+name);
    assert.equal(actual.headers.get("X-File-Version"),next.etag);
    assert.equal(await actual.text(),"def");
  }
});

test("一覧がページをまたいでもごみ箱のファイルを表示せず、完全削除の失敗後も復元できる",async () => {
  const folder = "20261220-193010", name = folder+"/manual.md";
  const put = await (await call("store/put?name="+name,{body:"残す"})).json();
  const files = [{name:"manual.md",etag:put.etag}];
  const change = (action,version,env) => call("history/"+action,{body:JSON.stringify({folder,version,files}),env});
  assert.equal((await change("delete",null)).status,200);
  const page = {STORE:{...STORE, list:async()=>({objects:[await STORE.head(put.key)],truncated:false})}};
  assert.equal((await (await call("history?cursor=next",{env:page})).json()).files.length,0);
  const trash = async () => (await (await call("history?trash=1&folder="+folder)).json()).states[0].version;
  const first = await trash();
  const failed = await change("purge",first,{STORE:{...STORE,delete:async()=>{throw new Error("offline")}}});
  assert.equal(failed.status,503);
  assert.notEqual(await trash(),first);
  assert.equal((await change("restore",await trash())).status,200);
  assert.equal(await (await call("history/file?name="+name)).text(),"残す");
});

test("排他制御の設定漏れでは書き込みを拒否する",async () => {
  const result = await call("store/put?name=20261220-210001/manual.md",{body:"本文",env:{FOLDERS:undefined}});
  assert.equal(result.status,503);
});

test("保存・録画確定が先なら古い一覧で削除できず、別の会話は待たない", {timeout:5000}, async () => {
  for (const recording of [false,true]) {
    const folder = recording ? "20261220-210003" : "20261220-210002";
    const name = folder+"/diary.md";
    const saved = await (await call("store/put?name="+name,{body:"前"})).json();
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const recordingId = crypto.randomUUID();
    async function commit(...args) {
      started.resolve();
      await release.promise;
      return STORE.put(...args);
    }
    const bucket = {...STORE,put:commit,resumeMultipartUpload:key=>({
      complete:()=>commit(key,"x",{customMetadata:{recordingId}})
    })};
    const env = {STORE:bucket};
    const saving = recording ? call("store/mpu-complete?name="+folder+"/recording-01.webm&uploadId=id",
      {env,body:JSON.stringify({recordingId,size:1,parts:[{partNumber:1,etag:"p"}]})})
      : call("store/put?name="+name,{env,body:"後"});
    await started.promise;
    const remove = call("history/delete",{env,body:JSON.stringify({folder,version:null,files:[{name:"diary.md",etag:saved.etag}]})});
    const other = await call("history/restore",{env,body:JSON.stringify({folder:"20261220-210004",version:null})});
    assert.equal(other.status,409);
    release.resolve();
    assert.equal((await saving).status,200);
    assert.equal((await remove).status,409);
    assert.equal(await STORE.head(saved.key.replace("diary.md",".history")),null);
  }
});

test("完全削除中の再送と再起動後の録画確定を拒否する", {timeout:5000}, async () => {
  const folder = "20261220-210005", name = folder+"/diary.md";
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const bucket = {...STORE,async delete(keys) { started.resolve(); await release.promise; await STORE.delete(keys); }};
  const env = {STORE:bucket};
  const put = () => call("store/put?name="+name,{env,body:"内容"});
  const saved = await (await put()).json();
  const change = (action,version) => call("history/"+action,{env,body:JSON.stringify({folder,version,files:[{name:"diary.md",etag:saved.etag}]})});
  assert.equal((await change("delete",null)).status,200);
  const marker = saved.key.replace("diary.md",".history");
  const purge = change("purge",(await STORE.head(marker)).etag);
  await started.promise;
  const late = put();
  await new Promise(resolve=>setTimeout(resolve,20));
  release.resolve();
  assert.equal((await purge).status,200);
  assert.equal((await (await late).json()).code,"FOLDER_PURGED");
  folders(bucket).restart();
  const complete = await call("store/mpu-complete?name="+folder+"/recording-01.webm&uploadId=id",{env,body:"{}"});
  assert.equal((await complete.json()).code,"FOLDER_PURGED");
  assert.equal(await STORE.head(marker),null);
  assert.equal(await STORE.head(saved.key),null);
});

test("中断した完全削除のアラームは残存ファイルをごみ箱に戻し、空の記録は閉じる",async () => {
  const { FolderQueue } = await import("../src/index.ts");
  for (const partial of [true,false]) {
    const root = "test/"+(partial ? "partial/" : "empty/");
    const state = new Map([["purge",root]]);
    const queue = new FolderQueue(STORE,{get:k=>state.get(k),put:(k,v)=>state.set(k,v),delete:k=>state.delete(k)});
    const marker = root+".history";
    await STORE.put(marker,"id",{customMetadata:{state:"purging"}});
    if (partial) await STORE.put(root+"manual.md","残す");
    await queue.alarm();
    await queue.alarm();
    assert.equal(state.get("purge"),partial ? undefined : "done");
    assert.equal((await STORE.head(marker))?.customMetadata.state,partial ? "trash" : undefined);
    assert.equal(!!await STORE.head(root+"manual.md"),partial);
  }
});

test("年月を限定し、削除保護は解除するまでWorkerが拒否する",async()=>{
  const folder="20280101-125900",name=folder+"/diary.md";
  const {etag}=await (await call("store/put?name="+name,{body:"日記"})).json();
  assert.equal((await call("history?period=202813")).status,400);
  assert.equal((await (await call("history?period=202802")).json()).files.length,0);
  const change=(action,version)=>call("history/"+action,{body:JSON.stringify({folder,version,files:[{name:"diary.md",etag}]})});
  const guard=await (await change("protect",null)).json();
  assert.ok(guard.version);
  const list=await (await call("history?period=202801")).json();
  assert.equal(list.states[0].protected,true);
  assert.equal((await change("delete",guard.version)).status,409);
  assert.equal((await change("unprotect",null)).status,409);
  const active=await (await change("unprotect",guard.version)).json();
  assert.equal((await change("delete",active.version)).status,200);
});

test("ごみ箱の保護期間内は別端末からの完全削除を拒否し、復元を許可する",async()=>{
  const folder="20280101-130001",name=folder+"/diary.md";
  const {etag}=await (await call("store/put?name="+name,{body:"保護対象"})).json();
  const change=(action,version,retention=0)=>call("history/"+action,{body:JSON.stringify({folder,version,retention,files:[{name:"diary.md",etag}]})});
  assert.equal((await change("delete",null,-1)).status,400);
  assert.equal((await change("delete",null,30)).status,200);
  const {states:[state]}=await (await call("history?trash=1&folder="+folder)).json();
  assert.ok(state.until>Date.now());
  assert.equal((await change("purge",state.version)).status,409);
  assert.equal((await change("restore",state.version)).status,200);
});

test("検索索引は32件の境界、編集と部分一致を扱う",async()=>{
  const {searchIndex}=await import("../../public/history-core.mjs");
  const rows=Array.from({length:75},(_,i)=>({manual:"手順"+i}));
  const search=searchIndex();
  assert.equal(search(rows,"順").length,75);
  assert.deepEqual(search(rows,"手順31"),[rows[31]]);
  rows[31].manual="NEW";
  assert.deepEqual(search(rows,"手順31"),[]);
  assert.deepEqual(search(rows,"new"),[rows[31]]);
});

test("案件名は標準形式だけを一覧に含め、編集と利用者の切替を反映する",async()=>{
  const folder="20261014-093305",name=folder+"/project.json";
  const save=async (body,version)=> (await (await call("store/put?name="+name,{body,version})).json()).etag;
  const list=async (sub="owner",opt="&projects=1")=>(await (await call("history?folder="+folder+opt,{sub})).json()).files;
  let tag=await save(JSON.stringify({project:"営業 📝 & 50%"}),"new");
  assert.equal((await list())[0].project,"営業 📝 & 50%");
  assert.equal((await list("owner",""))[0].project,undefined);
  assert.deepEqual(await list("other"),[]);
  tag=await save('{"project":""}',tag);
  assert.equal((await list())[0].project,"");
  for(const body of ['{"project":"A","extra":1}',"broken",JSON.stringify({project:"A".repeat(65)})]){
    tag=await save(body,tag);
    assert.ok(tag);
    assert.equal((await list())[0].project,undefined);
    assert.equal(await (await call("history/file?name="+name+"&version="+tag)).text(),body);
  }
});

test("履歴の全文取得はごみ箱の確認と条件付き GET だけで版を照合する",async()=>{
  const name="20261223-092233/manual.md";
  const {etag}=await (await call("store/put?name="+name,{body:"会議"})).json();
  const operations=[];
  const env={STORE:{...STORE,
    head(key){operations.push("HEAD "+key.split("/").pop());return STORE.head(key);},
    get(key,options){operations.push("GET "+options.onlyIf.etagMatches);return STORE.get(key,options);}
  }};
  const file=await call("history/file?name="+name+"&version="+etag,{env});
  assert.equal(file.headers.get("Content-Length"),"6");
  assert.equal(await file.text(),"会議");
  assert.deepEqual(operations,["HEAD .history","GET "+etag]);
  const stale=await call("history/file?name="+name+"&version=stale",{env});
  assert.equal(stale.status,409);
  assert.equal((await stale.json()).code,"HISTORY_CHANGED");
});

test("絞り込みの拡張・短縮と本文更新でも検索結果が各語の部分一致と等しい",async()=>{
  const {searchIndex}=await import("../../public/history-core.mjs");
  const rows=Array.from({length:101},(_,i)=>({manual:"確認 "+i+" 📝 注文書",project:"A"+i}));
  const search=searchIndex();
  for(const query of ["確認","確認 6","確認  sixty","確認 6","注文書","注文書u","注文書upd","注文書upd","📝","a","a10","a100"]) {
    if(query==="注文書upd") rows[32].manual="注文書UPDATE";
    assert.deepEqual(search(rows,query),rows.filter(row=>query.split(/\s+/).every(term=>(row.project+"\n"+row.manual).toLowerCase().includes(term))));
  }
});
