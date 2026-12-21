import test from "node:test";
import assert from "node:assert/strict";
import {createUsageJournal} from "../../public/usage-journal.mjs";

function fixture() {
  const map=new Map();
  const storage={
    get length(){return map.size;}, key:i=>[...map.keys()][i],
    getItem:k=>map.get(k), setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)
  };
  const calls=[];
  const open=(fetch=async()=>Response.json({ok:true,stored:true}),userId="alice")=>{
    const journal=createUsageJournal({window:new EventTarget(),localStorage:storage,setTimeout},
      (_,init)=>{calls.push(JSON.parse(init.body));return fetch();},()=>{},()=>{});
    journal.configure({db:true,userId});
    return journal;
  };
  return {map,calls,open};
}
const rid=crypto.randomUUID();
test("異常終了前の未送信の累計を同じ利用者に復旧し、別タブの進行中の接続を終了させない",async()=>{
  const {map,calls,open}=fixture();
  const first=open();
  first.save({rid,seconds:11});
  first.save({rid,seconds:18,modes:[5,12,1,0,0,0]});
  assert.equal(map.size,1);
  open(undefined,"bob");
  assert.equal(calls.length,0);
  open();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,1);
  assert.equal(calls[0].seconds,18);
  assert.deepEqual(calls[0].modes,[5,12,1,0,0,0]);
  assert.ok(calls[0].replay && !calls[0].ended);
  assert.equal(map.size,0);
});

test("古い成功応答は終了記録を削除せず、一時障害では最新の累計だけを自動再送する",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const {map,calls,open}=fixture();
  let release;
  const journal=open(async()=>{
    if (calls.length===1) await new Promise(resolve=>{release=resolve;});
    if (calls.length===2) return new Response("",{status:503});
    return Response.json({ok:true,stored:true});
  });
  const previous=journal.post({rid,seconds:10});
  await journal.post({rid,seconds:42,ended:true,reason:"private reason",openaiSessionId:"private id"});
  release();
  await previous;
  assert.equal(map.size,1);
  assert.doesNotMatch([...map.values()][0],/private/);
  t.mock.timers.tick(5000);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,3);
  assert.equal(calls[2].seconds,42);
  assert.ok(calls[2].ended && calls[2].replay);
  assert.equal(map.size,0);
});

test("Access 失効後の利用記録は同じ利用者で戻った時だけ一度再送する",async()=>{
  const window=new EventTarget();
  let owner="bob";
  const calls=[];
  const journal=createUsageJournal({window,setTimeout},async(path,init)=>{
    if (path==="/api/config") return Response.json({db:true,userId:owner});
    calls.push(JSON.parse(init.body));
    return calls.length===1 ? new Response("",{status:401}) : Response.json({ok:true,stored:true});
  },()=>{},()=>{});
  journal.configure({db:true,userId:"alice"});
  await journal.post({rid,seconds:120,ended:true});
  window.dispatchEvent(new Event("focus"));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,1);
  owner="alice";
  window.dispatchEvent(new Event("focus"));
  journal.resumeAfterLogin();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,2);
  assert.ok(calls[1].replay && calls[1].ended && calls[1].owner==="alice");
});
