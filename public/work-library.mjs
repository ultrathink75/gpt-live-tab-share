// 本人が選んだ控えだけを、このブラウザーに保存する。キーの先頭はAccess利用者。
export function library(window, owner) {
  if (!owner || !window.indexedDB) throw new Error("利用者または端末の保存機能を確認できません。");
  async function run(mode,action) {
    const db=await new Promise((resolve,reject)=>{
      const req=window.indexedDB.open("coach-work-library",1);
      req.onupgradeneeded=()=>req.result.createObjectStore("entries");
      req.onsuccess=()=>resolve(req.result);
      req.onerror=()=>reject(req.error);
    });
    try {
      return await new Promise((resolve,reject)=>{
        const tx=db.transaction("entries",mode);
        tx.onabort=()=>reject(tx.error);
        const req=action(tx.objectStore("entries"));
        tx.oncomplete=()=>resolve(req.result);
      });
    } finally { db.close(); }
  }
  return {
    async put(row) {
      const updated=Date.now();
      await run("readwrite",s=>s.put({...row,updated},[owner,row.id]));
      return updated;
    },
    remove:id=>run("readwrite",s=>s.delete([owner,id])),
    get:id=>run("readonly",s=>s.get([owner,id])),
    async list(){
      // 複合キーの第1要素だけで本人の控えに限定し、一度の読取処理で取得する。
      const range=window.IDBKeyRange?.bound([owner],[owner,[]],false,true);
      const rows=await run("readonly",store=>{
        if (range) return store.getAll(range);
        // IDBKeyRange を公開していない環境でも他の利用者の本文は読み込まない。
        const result=[];
        const keys=store.getAllKeys();
        keys.onsuccess=()=>{
          for (const key of keys.result) if(key[0]===owner) {
            const request=store.get(key);
            request.onsuccess=()=>result.push(request.result);
          }
        };
        return {result};
      });
      return rows.sort((a,b)=>b.updated-a.updated);
    }
  };
}
export function quotaMessage(limits,count) {
  if (!limits?.enabled || !limits.maxAI || limits.usedAI==null) return "";
  const left=Math.max(0,limits.maxAI-limits.usedAI);
  return left<count ? "本日の AI 利用枠は残り"+left+"回です。必要な"+count+"回に足りません。上限で処理が止まります。\n" : "";
}
export function diaryMarkdown(parts,results,marks) {
  return results.map((part,i)=>{
    const heading=parts.length>1 ? "# 第"+(i+1)+"部　"+parts[i][0].time+" から\n\n" : "";
    return heading+part.text+(part.incomplete?"\n\n> この日記は、出力が途中で切れています。「作業日記をつくる」で再試行できます。":"");
  }).join("\n\n---\n\n")+(marks.length ? "\n\n## 目印\n"+marks.join("\n") : "");
}
export function planDiary(context,parts,previous=[]) {
  const results=parts.map((entries,i)=>{
    const source=JSON.stringify([context,entries]);
    const saved=previous[i];
    return saved?.source===source && !saved.incomplete && saved.text ? saved : {source};
  });
  return {results,count:results.filter(x=>!x.text).length};
}
