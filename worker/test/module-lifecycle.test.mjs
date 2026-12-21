// 画面を起動せず、状態の寿命と境界を個別に確認する。
import {test} from "node:test";
import assert from "node:assert/strict";
import {createWakeLock} from "../../public/wake-lock.mjs";
import {createAccessRecovery} from "../../public/access-recovery.mjs";
import {createHistoryReader} from "../../public/history-reader.mjs";
import {createHistoryWriter} from "../../public/history-writer.mjs";

test("前の通話で要求した画面ロックが遅れて届いても新しいロックを維持する",async()=>{
  const pending=Promise.withResolvers();
  const released=[];
  const lock=id=>Object.assign(new EventTarget(),{async release(){released.push(id);}});
  let calls=0;
  const wake=createWakeLock({
    document:{visibilityState:"visible"},
    navigator:{wakeLock:{request:()=>++calls===1 ? pending.promise : Promise.resolve(lock("新"))}}
  },{enabled:()=>true,inCall:()=>true,log:assert.fail});
  const first=wake.keepAwake();
  wake.releaseWakeLock();
  await wake.keepAwake();
  pending.resolve(lock("旧"));
  await first;
  await wake.keepAwake();
  assert.equal(calls,2);
  assert.deepEqual(released,["旧"]);
  wake.releaseWakeLock();
  assert.deepEqual(released,["旧","新"]);
});

test("再認証を再試行しても元の期限を延長せず、再開ボタンの連打を無視する",t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
  const nodes={};
  const $=key=>nodes[key]??={};
  let resumes=0,expired=0;
  const recovery=createAccessRecovery({Date,setTimeout},{
    $,ui:{status:{},videoStatus:{}},fmtTime:String,addNote(){},releaseInputs(){},
    onResume(){resumes++;},onExpire(){expired++;recovery.clear();}
  });
  recovery.wait("失効");
  $("resumeAccess").onclick();
  $("resumeAccess").onclick();
  assert.equal(resumes,1);
  t.mock.timers.tick(170000);
  recovery.wait("再確認");
  t.mock.timers.tick(10000);
  assert.equal(expired,1);
  assert.equal(recovery.waiting,false);
  assert.equal($("accessRecovery").hidden,true);
  $("resumeAccess").onclick();
  assert.equal(resumes,1);
});

test("履歴の本文キャッシュは読込画面・所有者・保存先・版ごとに分離する",async()=>{
  let reads=0;
  const open=()=>createHistoryReader({
    timed:async(_path,_init,_ms,use)=>use(new Response(String(++reads)))
  });
  const item={cloud:true,owner:"A",prefix:"one/",name:"20261221-120000",files:new Map([["transcript.md",{etag:"1"}]])};
  const first=open(),second=open();
  const read=reader=>reader.read(item,"transcript.md");
  assert.equal(await read(first),"1");
  assert.equal(await read(first),"1");
  assert.equal(await read(second),"2");
  item.owner="B";
  assert.equal(await read(first),"3");
  item.prefix="two/";
  assert.equal(await read(first),"4");
  item.files.get("transcript.md").etag="2";
  assert.equal(await read(first),"5");
  first.clearBodyCache();
  assert.equal(await read(first),"6");
});

test("R2 保存の返答が途切れた場合は本文と版を照合し、書き込みを繰り返さない",async()=>{
  const name="manual.md", text="確認した手順";
  const item={cloud:true,name:"20261221-120000",prefix:"one/",baselines:new Map(),files:new Map(),conflicts:new Map(),failed:[]};
  let writes=0;
  const writer=createHistoryWriter({
    api:async()=>{writes++; throw new TypeError("offline");},
    timed:async(_path,_init,_ms,use)=>use(new Response(text,{headers:{"X-File-Version":"v2"}})),
    onConflictChange(){}
  });
  await writer.write(item,name,text);
  assert.equal(writes,1);
  assert.equal(item.baselines.get(name).text,text);
  assert.equal(item.files.get(name).etag,"v2");
  assert.equal(item.conflicts.size,0);
});
