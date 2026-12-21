// 利用秒数は接続ごとの累計。送信済みの古い応答で新しい控えを消さない。
export function createUsageJournal(browser, request, notify, refresh) {
  const {window} = browser;
  let storage, loginPending = false;
  let owner, prefix, timer, running, delay = 5000;
  const pending = new Map();
  const keyFor = item => prefix + item.rid + ":" + item.seconds + ":" + Number(item.ended);
  function save(data) {
    if (!prefix || !data.rid) return;
    const previous = pending.get(data.rid);
    if (previous?.ended && !data.ended) return;
    const item = {rid:data.rid, seconds:Math.max(previous?.seconds ?? 0,Math.floor(data.seconds)||0),
      modes:data.modes,ended:!!data.ended, reason:data.ended ? "client_closed" : null};
    if (item.ended && ["connection_lost_client","start_timeout"].includes(data.reason)) item.reason=data.reason;
    pending.set(item.rid,item);
    try {
      storage.setItem(keyFor(item),JSON.stringify(item));
      if (previous && keyFor(previous)!==keyFor(item)) storage.removeItem(keyFor(previous));
    } catch { notify("利用記録の控えを端末に保存できません。ページを閉じる前に通信を確認してください。"); }
    return item;
  }
  function remove(item) {
    if (pending.get(item.rid)===item) pending.delete(item.rid);
    try { storage.removeItem(keyFor(item)); } catch { /* 再送されても累計は増えない */ }
  }
  function retry() {
    if (timer || !pending.size) return;
    notify("利用記録の送信待ちです。通信が戻ると再送します。");
    timer=browser.setTimeout(()=>{timer=null; void flush();},delay);
    delay=Math.min(120000,delay*2);
  }
  async function send(data,item) {
    try {
      const res=await request("/api/usage",{
        method:"POST", keepalive:true, signal:AbortSignal.timeout(15000),
        headers:{"Content-Type":"application/json"}, body:JSON.stringify({...data,owner})
      });
      if (res.ok) {
        const result=await res.json();
        if (!item) return result;
        if (result.ok && result.stored) {
          remove(item);
          if (!pending.size) {
            clearTimeout(timer);
            timer=null;
            delay=5000;
            loginPending=false;
            notify("");
          }
          return result;
        }
      }
      if (item && [400,404].includes(res.status)) {
        remove(item);
        notify("対応する利用記録が見つかりません。管理者に確認してください。");
        return;
      }
      if ([401,403].includes(res.status)) {
        if (item && pending.get(item.rid)===item) {
          loginPending=true;
          notify("利用記録を送信できません。同じ利用者で再ログインしてください。");
        }
        return;
      }
    } catch { /* 通信復旧時に最新の累計だけを再送 */ }
    if (item && pending.get(item.rid)===item) retry();
  }
  async function flush() {
    if (running || !pending.size) return;
    running=true;
    let updated=false;
    try {
      if (loginPending) {
        // 認証失効後は送信先の利用者を確認するまで、累計の控えを保持する。
        try {
          const res=await request("/api/config",{cache:"no-store",signal:AbortSignal.timeout(10000)},{probe:true});
          if (!res.ok) { if (res.status>=500) retry(); return; }
          const cfg=await res.json();
          if (!cfg.db || cfg.userId!==owner) return;
          loginPending=false;
        } catch { retry(); return; }
      }
      for (const item of [...pending.values()]) {
        if (pending.get(item.rid)!==item) continue;
        if (!await send({...item,replay:true},item)) {
          if (pending.has(item.rid)) break;
          continue;
        }
        updated=true;
      }
    } finally {
      running=false;
      if (updated) void refresh();
    }
  }
  function resumeAfterLogin() {
    if (loginPending) void flush();
  }
  function configure(cfg) {
    if (!cfg.db || !cfg.userId || prefix) return;
    owner=cfg.userId;
    prefix="coach-usage-v1:"+owner+":";
    window.addEventListener("online",flush);
    window.addEventListener("focus",resumeAfterLogin);
    try {
      storage=browser.localStorage;
      for (let i=0;i<storage.length;i++) {
        const key=storage.key(i);
        if (!key?.startsWith(prefix)) continue;
        let item;
        try { item=JSON.parse(storage.getItem(key)); } catch { continue; }
        if (!item || !/^[0-9a-f-]{36}$/.test(item.rid) || !Number.isSafeInteger(item.seconds) ||
            item.seconds<0 || typeof item.ended!=="boolean" || keyFor(item)!==key) continue;
        const {rid,seconds,ended,reason}=item;
        const old=pending.get(rid);
        if (old && (old.seconds>seconds || (old.seconds===seconds && old.ended))) continue;
        const modes=Array.isArray(item.modes) && item.modes.length===6 &&
          item.modes.every(n=>Number.isSafeInteger(n) && n>=0) && item.modes.reduce((a,n)=>a+n,0)<=seconds ? item.modes : undefined;
        pending.set(rid,{rid,seconds,modes,ended,reason:["connection_lost_client","start_timeout"].includes(reason)?reason:"client_recovered"});
      }
    } catch { notify("端末の利用記録を読み込めません。"); }
    void flush();
  }
  return {configure,save,flush,resumeAfterLogin,post:data=>send(data,save(data))};
}
