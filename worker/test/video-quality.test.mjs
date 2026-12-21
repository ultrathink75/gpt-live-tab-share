import test from "node:test";
import assert from "node:assert/strict";
import {createVideoQuality} from "../../public/video-quality.mjs";

const report = ({loss=.005,rtt=.1,capacity=2_000_000,limited=false,timestamp}={}) => new Map([
  ["audio",{type:"outbound-rtp",kind:"audio",qualityLimitationReason:"bandwidth"}],
  ["out",{id:"out",type:"outbound-rtp",kind:"video",transportId:"t",remoteId:"remote",bytesSent:0,
    qualityLimitationReason:limited?"bandwidth":"none"}],
  ["remote",{type:"remote-inbound-rtp",timestamp,fractionLost:loss}],
  ["t",{type:"transport",selectedCandidatePairId:"pair"}],
  ["unused",{type:"candidate-pair",currentRoundTripTime:5}],
  ["pair",{type:"candidate-pair",currentRoundTripTime:rtt,availableOutgoingBitrate:capacity}]
]);

async function setup(quality="sharp", overrides={}) {
  const writes=[], ui=[];
  let stats=report(), time=0;
  const sender={
    getParameters:()=>({encodings:[{}]}),
    setParameters:async p=>writes.push(p.encodings[0]),
    getStats:async()=>stats,
    ...overrides,
  };
  const controller=createVideoQuality(message=>ui.push(message));
  await controller.configure(sender,"screen",quality,true);
  async function tick(input,count=1) {
    stats=report(input);
    for(let i=0;i<count;i++) await controller.sample(time+=3000);
  }
  return {sender,controller,ui,tick,writes};
}

test("送信側の帯域制限・損失率・推定帯域の各指標で段階的に抑え、5回ずつ安定すれば戻す",async()=>{
  for(const bad of [{limited:true},{loss:.09},{capacity:150000}]) {
    const {tick,writes,ui}=await setup();
    await tick(bad);
    await tick({},2);
    assert.equal(writes.length,1);
    await tick(bad,2);
    assert.match(ui.at(-1),/軽量/);
    await tick(bad,2);
    assert.match(ui.at(-1),/低帯域/);
    await tick({loss:.03},5);
    await tick({},4);
    assert.equal(writes.length,3);
    await tick({},6);
    assert.deepEqual(writes.map(q=>[q.maxFramerate,q.maxBitrate,q.scaleResolutionDownBy]),[
      [2,1500000,1],[1,650000,1],[1,300000,2],[1,650000,1],[2,1500000,1]
    ]);
  }
});

test("静止画や別経路の遅延では下げず、測定間隔と受信報告の重複を考慮する",async()=>{
  const {tick,writes,controller}=await setup("normal");
  await tick({},5);
  await tick({timestamp:1,loss:.1},3);
  await tick({rtt:1,limited:true});
  await controller.sample(27500);
  assert.equal(writes.length,1);
  await tick({rtt:1,limited:true});
  assert.equal(writes.at(-1).maxFramerate,3);
  await tick({},5);
  assert.equal(writes.at(-1).maxFramerate,5);
  assert.equal(writes.at(-1).maxBitrate,1000000);
});

test("停止・手動切替・カメラ切替のあとに古い通信統計が返っても適用しない",async()=>{
  for(const mode of ["stop","screen","camera"]) {
    const {sender,controller,ui,writes,tick}=await setup();
    await tick({loss:.1});
    let resolve;
    sender.getStats=()=>new Promise(r=>{resolve=r;});
    const pending=controller.sample(6000);
    if(mode==="stop") controller.stop();
    else await controller.configure(sender,mode,"normal",mode==="camera");
    resolve(report({loss:.1}));
    await pending;
    await controller.sample(9000);
    assert.equal(writes.at(-1).maxFramerate,{stop:2,screen:5,camera:15}[mode]);
    if(mode==="stop") assert.equal(ui.at(-1),"");
    else assert.match(ui.at(-1),/固定/);
  }
});

test("統計の取得失敗時は設定を維持し、復旧すると再び調整する",async()=>{
  const {controller,sender,ui,writes}=await setup("sharp",{getStats:async()=>{throw new Error();}});
  for (const t of [0,3000,6000]) await controller.sample(t);
  assert.match(ui.at(-1),/取得できません/);
  assert.equal(writes.length,1);
  sender.getStats=async()=>report({rtt:.6,loss:.1});
  await controller.sample(9000);
  await controller.sample(12000);
  assert.match(ui.at(-1),/軽量/);
});

test("送信設定を簡略化して再試行し、設定自体に非対応でも会話を妨げない",async()=>{
  let transaction=0;
  const seen=[];
  const {tick,ui}=await setup("normal",{
    getParameters:()=>({transactionId:++transaction,encodings:[{}]}),
    setParameters:async p=>{
      seen.push(p.transactionId);
      if(p.degradationPreference || p.encodings[0].scaleResolutionDownBy) throw new Error();
    },
  });
  await tick({loss:.2},2);
  assert.deepEqual(seen,[1,2,3,4,5,6]);
  assert.match(ui.at(-1),/3 fps/);
  assert.doesNotMatch(ui.at(-1),/縦横/);
  assert.match((await setup("sharp",{getParameters:undefined})).ui.at(-1),/ブラウザーの制御/);
});

test("同じ送信元の設定変更を直列化し、最後に選んだ画質を維持する",async()=>{
  const {sender,controller,ui}=await setup();
  let resume;
  const changes=[];
  sender.setParameters=async p=>{
    changes.push(p.encodings[0].maxFramerate);
    if(changes.length===1) await new Promise(r=>{resume=r;});
  };
  const first=controller.configure(sender,"screen","normal",true);
  await Promise.resolve();
  const latest=controller.configure(sender,"screen","sharp",false);
  await Promise.resolve();
  assert.deepEqual(changes,[5]);
  resume();
  await Promise.all([first,latest]);
  assert.deepEqual(changes,[5,2]);
  assert.match(ui.at(-1),/固定.*2 fps/);
});

test("合成映像は軽量時に解像度を保ち低帯域でも3fpsを目標にし、回復後は元に戻す",async()=>{
  const {controller,sender,writes,tick}=await setup();
  await controller.configure(sender,"combined","sharp",true);
  await tick({limited:true},4);
  await tick({},10);
  assert.deepEqual(writes.slice(1).map(p=>[p.maxFramerate,p.maxBitrate,p.scaleResolutionDownBy]),[
    [15,2000000,1],[8,1000000,1],[3,350000,2],[8,1000000,1],[15,2000000,1]
  ]);
});

test("固定画質でも診断用の数値だけを返し、古い統計や停止後は消す",async()=>{
  const {controller,sender,writes}=await setup();
  const stats=report({loss:.06, rtt:.175, capacity:1200000});
  stats.get("pair").address="private-address";
  sender.getStats=async()=>stats;
  await controller.configure(sender,"camera","normal",false);
  await controller.sample(1000);
  assert.equal(controller.snapshot(1001),null);
  await controller.sample(4000,true);
  assert.deepEqual(controller.snapshot(4001),{rttMs:175,lossPercent:6,availableKbps:1200,
    bandwidthLimited:false,degraded:true,mode:"固定"});
  assert.equal(writes.length,2);
  assert.equal(controller.snapshot(14000),null);
  controller.stop();
  assert.equal(controller.snapshot(4001),null);
});

test("送信の実測だけを取得できるときも解像度とfpsを表示し、回線状態は推測しない",async()=>{
  const {controller,sender,writes}=await setup();
  sender.getStats=async()=>new Map([["video",{type:"outbound-rtp",kind:"video",frameWidth:1280,frameHeight:720,framesPerSecond:4.93}]]);
  for (const now of [1000,4000,7000]) await controller.sample(now);
  const value=controller.snapshot(7001);
  assert.deepEqual([value.width,value.height,value.fps,value.degraded],[1280,720,4.9,null]);
  assert.equal(writes.length,1);
});

test("直接 fps が得られない場合は同じ送信元のフレーム数の差を使う",async()=>{
  const {controller,sender}=await setup();
  let id="a",count=10,timestamp=3000;
  sender.getStats=async()=>new Map([[id,{id,type:"outbound-rtp",kind:"video",framesSent:count,timestamp}]]);
  await controller.sample(timestamp);
  assert.equal(controller.snapshot(timestamp),null);
  count=28;
  await controller.sample(timestamp+=3000);
  assert.equal(controller.snapshot(timestamp).fps,6);
  id="b";
  await controller.sample(timestamp+=3000);
  assert.equal(controller.snapshot(timestamp),null);
});

test("送信量とエンコード時間を差分で求め、CPU制限と回線悪化を区別する",async()=>{
  const {controller,sender,writes}=await setup();
  const out={type:"outbound-rtp",kind:"video",id:"secret",ssrc:1,timestamp:1000,
    bytesSent:200,framesEncoded:2,totalEncodeTime:.02,qualityLimitationReason:"cpu"};
  sender.getStats=async()=>new Map([[out.id,out]]);
  const sample=async (now,changes={})=>{
    Object.assign(out,{timestamp:now},changes);
    await controller.sample(now);
    return controller.snapshot(now);
  };
  assert.equal((await sample(1000)).sentKbps,undefined);
  const v=await sample(4000,{bytesSent:150200,framesEncoded:17,totalEncodeTime:.11});
  assert.deepEqual([v.sentKbps,v.encodeMs,v.cpuLimited,v.degraded],[400,6,true,null]);
  assert.doesNotMatch(JSON.stringify(v),/secret|ssrc/);
  const idle=await sample(7000);
  assert.equal(idle.sentKbps,0);
  assert.equal(idle.encodeMs,undefined);
  for (const value of [await sample(10000,{ssrc:2}),await sample(13000,{bytesSent:0,framesEncoded:0,totalEncodeTime:0}),
    await sample(25000,{bytesSent:100,framesEncoded:1,totalEncodeTime:.01})]) {
    assert.equal(value.sentKbps,undefined);
    assert.equal(value.encodeMs,undefined);
  }
  assert.deepEqual(writes.map(p=>p.maxBitrate),[1500000,650000,300000]);
});

test("通信統計の取得待ちで古い値の表示期限を延長せず、停止後の応答を履歴に渡さない",async()=>{
  const {sender}=await setup();
  const rows=[];
  const quality=createVideoQuality(()=>{},(...args)=>rows.push(args));
  await quality.configure(sender,"screen","sharp",true);
  await quality.sample(1000);
  const deferred=Promise.withResolvers();
  sender.getStats=()=>deferred.promise;
  const loading=quality.sample(6000);
  assert.equal(quality.snapshot(11000),null);
  quality.stop();
  deferred.resolve(report());
  await loading;
  assert.equal(rows.length,1);
  assert.equal(rows[0][2],true);
});

async function processing({kind="combined",enabled=true}={}) {
  const {sender,controller,ui,writes}=await setup();
  writes.length=0;
  await controller.configure(sender,kind,"normal",enabled);
  let clock=0;
  const out={id:"video",type:"outbound-rtp",kind:"video",ssrc:1,framesEncoded:0,totalEncodeTime:0};
  let stats;
  sender.getStats=async()=>stats;
  async function sample({reason="none",ms=10,frames=10,network=false,loss=.001,repeat=false,gap=3000}={}) {
    clock+=gap;
    if(!repeat) {
      out.timestamp=clock;
      out.framesEncoded+=frames;
      out.totalEncodeTime+=frames*ms/1000;
    }
    out.qualityLimitationReason=reason;
    stats=new Map([[out.id,out]]);
    if(network) stats.set("remote",{type:"remote-inbound-rtp",localId:out.id,timestamp:clock,fractionLost:loss});
    await controller.sample(clock,true);
    return controller.snapshot(clock);
  }
  async function run(n,opts) {
    for(let i=0;i<n;i++) await sample(opts);
  }
  return {sample,run,ui,rates:()=>writes.map(p=>p.maxFramerate)};
}

test("CPU制限が続いた場合だけ段階的に調整し、回線だけの回復や欠測では戻さない",async()=>{
  const {sample,run,rates,ui}=await processing();
  await sample({reason:"cpu"});
  await sample({reason:"cpu",repeat:true});
  await sample({reason:"cpu"});
  await sample({reason:"cpu",gap:15000});
  assert.deepEqual(rates(),[15]);
  await sample({reason:"cpu"});
  assert.deepEqual(rates(),[15,8]);
  await run(2,{reason:"cpu"});
  assert.match(ui.at(-1),/最軽量.*CPU 制限/);
  await run(6,{reason:null,network:true});
  await run(4,{});
  assert.deepEqual(rates(),[15,8,3]);
  await run(6,{});
  assert.deepEqual(rates(),[15,8,3,8,15]);
  assert.doesNotMatch(ui.at(-1),/調整理由/);
});

test("同時配信は送信上限に応じて遅延を判定し、一段上でも処理に余裕が続けば戻す",async()=>{
  const {sample,run,rates,ui}=await processing();
  await sample();
  await run(3,{ms:120,frames:1});
  await run(2,{ms:50});
  assert.deepEqual(rates(),[15]);
  const high=await sample({ms:60});
  assert.equal(high.encodeSlow,true);
  assert.equal(high.degraded,null);
  await sample({ms:60});
  assert.match(ui.at(-1),/軽量.*エンコード遅延/);
  await run(6,{ms:60});
  await run(6,{frames:0,network:true});
  await run(4,{ms:30});
  assert.deepEqual(rates(),[15,8]);
  await sample({ms:30});
  assert.deepEqual(rates(),[15,8,15]);
});

test("画面共有の通信悪化と処理負荷を別々に数え、同時悪化でも一度に一段だけ下げる",async()=>{
  const {sample,run,rates,ui}=await processing({kind:"screen"});
  await sample({reason:"cpu",network:true});
  await sample({network:true,loss:.1});
  await sample({network:true,ms:170});
  assert.deepEqual(rates(),[5]);
  await run(2,{network:true,loss:.1,reason:"cpu"});
  assert.deepEqual(rates(),[5,3]);
  assert.match(ui.at(-1),/通信悪化.*CPU 制限/);
  await run(5,{});
  assert.deepEqual(rates(),[5,3]);
  await run(5,{network:true});
  assert.deepEqual(rates(),[5,3,5]);
});

test("固定画質とカメラ単独ではCPU制限とエンコード遅延を診断しても送信設定を変更しない",async()=>{
  for (const opts of [{enabled:false},{kind:"camera"}]) {
    const {sample,run,rates}=await processing(opts);
    await run(4,{reason:"cpu",ms:95});
    const v=await sample({reason:"cpu",ms:95});
    assert.equal(v.cpuLimited,true);
    assert.equal(v.encodeSlow,true);
    assert.equal(v.mode,"固定");
    assert.deepEqual(rates(),[15]);
  }
});

test("統計の期限切れは同じ送信元に2件まで。遅延応答で悪化を判定せず、空きができたら再測定する",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
  const requests=[];
  const {controller,sender,writes,ui}=await setup("normal",{getStats(){
    const job=Promise.withResolvers();
    requests.push(job);
    return job.promise;
  }});
  const expire=async()=>{
    const pending=controller.sample(Date.now());
    t.mock.timers.tick(6000);
    await pending;
  };
  await expire();
  assert.equal(controller.waiting,"stats");
  assert.match(ui.at(-1),/再測定/);
  await expire();
  await controller.configure(sender,"screen","normal",true);
  for(let i=0;i<10;i++) await expire();
  assert.equal(requests.length,2);
  requests[0].resolve(report({loss:.4}));
  await Promise.resolve();
  assert.equal(controller.snapshot(Date.now()),null);
  const valid=controller.sample(Date.now());
  assert.equal(requests.length,3);
  requests[2].resolve(report({loss:.2}));
  await valid;
  assert.equal(controller.snapshot(Date.now()).lossPercent,20);
  assert.equal(controller.waiting,null);
  assert.match(ui.at(-1),/通常/);
  requests[1].reject(new Error("late"));
  await Promise.resolve();
  assert.equal(writes.length,2);
  t.mock.timers.tick(3000);
  const next=controller.sample(Date.now());
  requests[3].resolve(report({loss:.2}));
  await next;
  assert.equal(writes.at(-1).maxFramerate,3);
});

test("設定の変更待ちでも統計を更新し、同じ送信元では最後に選んだ設定だけを続けて適用する",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
  const {controller,sender,ui}=await setup("normal");
  const started=Promise.withResolvers(), slow=Promise.withResolvers();
  const changes=[];
  sender.setParameters=async p=>{
    changes.push(p.encodings[0].maxFramerate);
    started.resolve();
    await slow.promise;
  };
  sender.getStats=async()=>report({loss:.2});
  await controller.sample(1000);
  const pending=controller.sample(4000);
  await started.promise;
  t.mock.timers.tick(6000);
  assert.equal(controller.waiting,"settings");
  assert.match(ui.at(-1),/変更を待って/);
  sender.getStats=async()=>report({loss:.08});
  await controller.sample(10000);
  assert.equal(controller.snapshot(10000).lossPercent,8);
  const jobs=[];
  for(let i=0;i<20;i++) jobs.push(controller.configure(sender,"combined","normal",true));
  jobs.push(controller.configure(sender,"screen","sharp",false));
  assert.deepEqual(changes,[3]);
  slow.resolve();
  await Promise.all([pending,...jobs]);
  assert.deepEqual(changes,[3,2]);
  assert.equal(controller.waiting,null);
  assert.match(ui.at(-1),/固定.*2 fps/);
});

test("同時刻の統計は重複して判定せず、停止時には未完了の測定待ちを解除する",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
  const stale=report({loss:.3,limited:true});
  stale.get("out").timestamp=1000;
  const {controller,sender,writes,ui}=await setup("sharp",{getStats:async()=>stale});
  for(const now of [1000,4000,7000]) await controller.sample(now);
  assert.equal(writes.length,1);
  assert.equal(controller.snapshot(7000),null);
  const deferred=Promise.withResolvers();
  sender.getStats=()=>deferred.promise;
  const reading=controller.sample(10000);
  controller.stop();
  await reading;
  t.mock.timers.tick(100000);
  deferred.resolve(stale);
  await Promise.resolve();
  assert.equal(controller.waiting,null);
  assert.equal(ui.at(-1),"");
});

test("ブラウザーのタイマーより先に期限を過ぎた応答が届いても自動画質を変更しない",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
  const {controller,sender,writes}=await setup();
  sender.getStats=async()=>report({limited:true});
  await controller.sample(1000);
  const late=Promise.withResolvers();
  sender.getStats=()=>late.promise;
  const pending=controller.sample(4000);
  t.mock.timers.setTime(9000);
  late.resolve(report({limited:true}));
  await pending;
  assert.equal(controller.waiting,"stats");
  assert.equal(writes.length,1);
  assert.equal(controller.snapshot(9000),null);
});

test("送信側が停止した間だけ接続側の同一映像で調整し、遅れて届いた結果は採用しない",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
  const {sender,controller,writes}=await setup();
  const track=sender.track={id:"private-track",readyState:"live"};
  const blocked=Promise.withResolvers();
  let direct=0,alternate=0;
  sender.getStats=()=>++direct===1 ? blocked.promise : report();
  const peer={async getStats(target){
    assert.equal(target,track);
    alternate++;
    return report({limited:true});
  }};
  await controller.configure(sender,"screen","normal",true,{peer,track});
  const first=controller.sample(1000);
  t.mock.timers.tick(6000);
  await first;
  assert.equal(controller.waiting,"stats");
  await controller.sample(7000);
  await controller.sample(10000);
  assert.equal(controller.waiting,null);
  assert.equal(controller.snapshot(10000).viaPeer,true);
  assert.doesNotMatch(JSON.stringify(controller.snapshot(10000)),/private-track/);
  assert.equal(writes.at(-1).maxFramerate,3);
  blocked.resolve(report({loss:.7}));
  await Promise.resolve();
  assert.equal(controller.snapshot(10000).bandwidthLimited,true);
  await controller.sample(13000);
  assert.equal(controller.snapshot(13000).viaPeer,undefined);
  assert.deepEqual([direct,alternate],[2,2]);
});

test("両経路で応答が止まっても未完了の取得を合計2件に抑え、空いた経路で測定する",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
  const {sender,controller}=await setup();
  const track=sender.track={id:"track",readyState:"live"};
  const primary=Promise.withResolvers(), fallback=Promise.withResolvers();
  let requests=0;
  sender.getStats=()=>{requests++;return primary.promise;};
  const peer={getStats(){requests++;return fallback.promise;}};
  await controller.configure(sender,"screen","normal",true,{peer,track});
  for(let i=0;i<12;i++){
    const job=controller.sample(Date.now());
    t.mock.timers.tick(6000);
    await job;
  }
  assert.equal(requests,2);
  assert.equal(controller.waiting,"stats");
  assert.equal(controller.snapshot(Date.now()),null);
  fallback.resolve(report({loss:.7}));
  await Promise.resolve();
  peer.getStats=async()=>report({loss:.02});
  await controller.sample(Date.now());
  assert.equal(controller.snapshot(Date.now()).lossPercent,2);
  controller.stop();
  primary.reject(new Error("late"));
});

test("送信側が失敗したら接続側で計測し、30秒後に通常経路を再試行する",async()=>{
  const {sender,controller}=await setup();
  const track=sender.track={id:"track",readyState:"live"};
  let direct=0,alternate=0;
  sender.getStats=async()=>{
    if (++direct===1) throw new Error("unavailable");
    return report();
  };
  const peer={getStats:async()=>{alternate++; return report();}};
  await controller.configure(sender,"screen","sharp",false,{peer,track});
  for(let i=0;i<10;i++) await controller.sample(i*3000,true);
  assert.deepEqual([direct,alternate],[1,9]);
  assert.equal(controller.snapshot(27000).viaPeer,true);
  await controller.sample(30000,true);
  assert.equal(direct,2);
  assert.equal(controller.snapshot(30000).viaPeer,undefined);
});

test("接続側の複数映像・別トラック・切り替え中の結果は送信画質と履歴に使わない",async()=>{
  const {sender,writes}=await setup();
  const track=sender.track={id:"current",readyState:"live"};
  delete sender.getStats;
  const values=[];
  const controller=createVideoQuality(()=>{},(_,metrics)=>{if(metrics) values.push(metrics);});
  const multiple=report({limited:true});
  multiple.set("other",{type:"outbound-rtp",kind:"video",id:"other"});
  const different=report({limited:true});
  different.get("out").mediaSourceId="source";
  different.set("source",{trackIdentifier:"wrong"});
  const late=Promise.withResolvers();
  const queue=[multiple,different,late.promise];
  const peer={getStats:()=>queue.shift()};
  await controller.configure(sender,"screen","sharp",true,{peer,track});
  await controller.sample(0);
  await controller.sample(3000);
  const pending=controller.sample(6000);
  sender.track={id:"new"};
  late.resolve(report({limited:true}));
  await pending;
  assert.deepEqual(values,[]);
  assert.equal(controller.snapshot(6000),null);
  assert.equal(writes.length,2);
});

test("十分な帯域ならRTT 500msだけで下げず、300msでも一時的な損失から復帰する",async()=>{
  const {writes,tick}=await setup();
  await tick({rtt:.5,loss:0,capacity:5000000},40);
  assert.equal(writes.length,1);
  await tick({rtt:.3,loss:.1,capacity:5000000},3);
  assert.equal(writes.at(-1).maxFramerate,1);
  assert.equal(writes.at(-1).scaleResolutionDownBy,1);
  await tick({rtt:.3,loss:0,capacity:5000000},5);
  assert.equal(writes.at(-1).maxFramerate,2);
});

test("損失3%で30秒安定するごとに一段戻し、4%と6%の交互では上げない",async()=>{
  const {tick,writes}=await setup();
  const sample=loss=>({loss,capacity:5e6});
  await tick(sample(.10),10);
  for(let n=0;n<70;n++) await tick(sample(n%2?.04:.06));
  await tick({loss:.03,capacity:500000},15);
  await tick(sample(.03),10);
  assert.equal(writes.length,3);
  await tick(sample(.03),60);
  assert.deepEqual(writes.map(x=>x.maxBitrate),[1500000,650000,300000,650000,1500000]);
});

test("試行直後に悪化したら次の試行まで60秒待つ",async()=>{
  const {tick,writes}=await setup();
  await tick({loss:.10},4);
  await tick({loss:.03},11);
  await tick({loss:.06},2);
  await tick({loss:.03},20);
  assert.deepEqual(writes.map(x=>x.maxBitrate),[1500000,650000,300000,650000,300000]);
  await tick({loss:.03});
  assert.equal(writes.at(-1).maxBitrate,650000);
});

test("平均3%の損失は測定値がばらついても画質を戻し、平均6%では上げない",async()=>{
  const run=async values=>{
    const {tick,writes}=await setup();
    await tick({loss:.12},5);
    for(let n=0;n<60;n++) await tick({loss:values[n%values.length],capacity:5e6});
    return writes.map(x=>x.maxBitrate);
  };
  assert.deepEqual(await run([.03,0,.06,.02,.04]),[1500000,650000,300000,650000,1500000]);
  assert.deepEqual(await run([.04,.09,.05,.07,.05]),[1500000,650000,300000]);
});

test("直近の平均が低ければ5%台の損失が2回続いても下げず、8%以上ならすぐに下げる",async()=>{
  const {tick,writes}=await setup();
  await tick({loss:0,capacity:5e6},10);
  await tick({loss:.06,capacity:5e6},2);
  assert.equal(writes.length,1);
  await tick({loss:.08,capacity:5e6},2);
  assert.equal(writes.at(-1).maxBitrate,650000);
});
