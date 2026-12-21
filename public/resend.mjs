// 手動送信は同じ操作だけを再試行する。認証・競合・検証エラーは待機しない。
export async function retryStep(run, signal, notify, online = globalThis.window) {
  for (let n=0;;n++) {
    signal.throwIfAborted();
    try { return await run(); }
    catch (e) {
      signal.throwIfAborted();
      if (n>=3 || e.access || [401,403,409].includes(e.status) ||
          !(e.temporary || e.network || [408,429].includes(e.status) || e.status>=500)) throw e;
      notify(n+1);
      await new Promise((resolve,reject)=>{
        const done=()=>{
          clearTimeout(timer);
          signal.removeEventListener("abort",done);
          online?.removeEventListener?.("online",done);
          if(signal.aborted) reject(signal.reason); else resolve();
        };
        const timer=setTimeout(done,online?.navigator?.onLine===false ? 60000 : 500*2**n);
        signal.addEventListener("abort",done,{once:true});
        online?.addEventListener?.("online",done,{once:true});
      });
      if (online?.navigator?.onLine===false) throw e;
    }
  }
}

export function manualTransfers({document,window,Blob}, $, storeFetch) {
  const active=new Set();
  async function send(session,file,size,run) {
    const id=JSON.stringify([session.storePrefix,session.name,file]);
    if (active.has(id)) throw new Error("このファイルは再送信中です。");
    const controller=new AbortController();
    const row=document.createElement("div"), label=document.createElement("span");
    const meter=document.createElement("progress"), stop=document.createElement("button");
    meter.max=Math.max(size,1);
    meter.setAttribute("aria-label",file+" の再送信");
    stop.textContent="再送信を中止";
    stop.onclick=()=>controller.abort();
    row.append(label,meter,stop);
    $("manualTransfers").append(row);
    active.add(id);
    let bytes=0, retries=0;
    const amount=x=>x<1048576 ? x+" B" : (x/1048576).toFixed(1)+" MiB";
    function render(state) {
      meter.value=bytes;
      label.textContent=file+" ・ "+amount(bytes)+" / "+amount(size)+" ・ 再試行 "+retries+" 回 ・ "+state;
    }
    async function step(action, init, extra, timeout) {
      const commit=action==="mpu-complete" || action==="put";
      const result=await retryStep(()=>{
        render(commit ? "保存確認中" : "送信中");
        return storeFetch(session,action,file,{...init,signal:controller.signal},extra,timeout);
      },
        controller.signal,()=>{retries++;render("再試行待ち");},window);
      if (action==="mpu-part") bytes+=init.body.size;
      if (commit) bytes=size;
      render(commit ? "確認中" : "送信中");
      return result;
    }
    try { return await run(step); }
    catch (e) {
      if (controller.signal.aborted) throw new Error("再送信を中止しました。確定中の場合は保存先を確認してください。");
      throw e;
    } finally { active.delete(id); row.remove(); }
  }
  const resendText=(session,file,body)=>send(session,file,new Blob([body]).size,
    step=>step("put",{method:"POST",headers:{"Content-Type":"text/plain; charset=utf-8"},body}));
  return {send,resendText};
}
