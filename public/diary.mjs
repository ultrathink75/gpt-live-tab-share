import {library,quotaMessage,diaryMarkdown,planDiary} from "./work-library.mjs";
// Worker の件数・文字数上限に合わせる。長い一発言もサロゲートペアを割らずに分ける。
export function diaryParts(records) {
  const parts=[];
  let batch=[], used=0;
  for (const {who,time,text} of records) {
    // 自動生成された通話IDや録画のファイル名はAIに送らない。
    if (who==="note" && !text.startsWith("★ ")) continue;
    for (let start=0;start<text.length;) {
      let end=Math.min(start+600,text.length);
      if (end<text.length && /[\uD800-\uDBFF]/.test(text[end-1])) end--;
      const piece=text.slice(start,end);
      start=end;
      if (!piece.trim()) continue;
      const size=piece.length+16; // 時刻、話者、区切りと改行
      if (batch.length===400 || used+size>24000) {
        parts.push(batch);
        batch=[];
        used=0;
      }
      batch.push({who,time,text:piece});
      used+=size;
    }
  }
  if (batch.length) parts.push(batch);
  return parts.filter(part=>part.some(entry=>entry.who!=="note"));
}

export function createDiary({ navigator, setTimeout, window, document }, {
  ui, getSession, getLimits, transcript, appFetch, saveTextFile, noteSaved, trackSave, showWarn, refreshLimits
}) {
  const progress=document.getElementById("diaryProgress");
  const stop=document.getElementById("stopDiary");
  let diaryText = "";
  function beginSession() {
    diaryText = "";
    progress.textContent="";
    stop.hidden=true;
    ui.diaryText.textContent = "";
    ui.diaryBox.classList.add("hidden");
    ui.makeDiary.textContent = "作業日記をつくる";
    ui.copyDiary.textContent = "日記をコピー";
  }
  stop.onclick=()=>{
    const session=getSession();
    if (session?.writingDiary) {
      session.stopDiary=true;
      stop.disabled=true;
      progress.textContent="処理中の部分が終わったら停止します。";
    }
  };

  ui.makeDiary.onclick = () => {
    const session = getSession();
    if (!session || session.writingDiary) return;
    const entries=transcript.recordsForServer({notes:true,maxItems:Infinity,maxChars:Infinity});
    const parts=diaryParts(entries);
    const marks=entries.filter(r=>r.who==="note" && r.text.startsWith("★ ")).map(r=>"- "+r.time+" "+r.text);
    if (!parts.length) return;
    const context={site:session.site,os:session.os,focus:session.focus};
    const {results,count}=planDiary(context,parts,session.diaryParts);
    const warning=quotaMessage(getLimits(),count);
    if (count && (parts.length>1 || warning) && !window.confirm(
      warning+"全 "+parts.length+" 部のうち AI を "+count+" 回利用します。作成済みの部分は再利用します。各回に料金がかかります。続けますか？")) return;
    session.diaryParts=results;
    const keep=document.getElementById("keepDiary").checked;
    ui.makeDiary.disabled = true;
    session.diaryFailed = session.stopDiary = false;
    session.writingDiary = true;
    stop.hidden=parts.length===1;
    stop.disabled=false;
    return trackSave(generate(session,context,parts,marks,keep));
  };

  async function requestPart(context,entries) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 180000);
    try {
      const res = await appFetch("/api/diary", {
        method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({transcript:entries,...context,owner:getSession()?.owner}),signal:ctl.signal
      });
      const j = await res.json().catch(()=>({}));
      if (ctl.signal.aborted) throw new Error();
      if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
      if (typeof j.diary!=="string" || !j.diary.trim()) throw new Error("日記の応答を確認できませんでした。");
      return {text:j.diary,incomplete:!!j.incomplete};
    } catch(e) {
      if (ctl.signal.aborted) throw new Error("時間内に返事がありませんでした。もう一度試してください。");
      throw e;
    } finally { clearTimeout(timer); }
  }

  async function generate(session,context,parts,marks,keep) {
    const completed=session.diaryParts;
    let db,job;
    async function checkpoint(text) {
      if (!keep || !db) return;
      try {
        await db.put(text && !completed.some(r=>r.incomplete)
          ? {id:job.id,title:job.title,text,diaryFolder:session.name}
          : {...job,text,results:completed});
      } catch { db=null; showWarn("端末に控えを保存できません。このタブを閉じずに続けてください。"); }
    }
    ui.makeDiary.textContent = "日記を書いています…";
    try {
      if (keep) {
        db=library(window,session.owner);
        job={id:session.jobId ??= crypto.randomUUID(),title:"作業日記 "+session.name,diaryFolder:session.name,parts,context,marks};
        await checkpoint();
      }
      for(let i=0;i<parts.length;i++) {
        if (completed[i].text) continue;
        if (session.stopDiary || session!==getSession()) throw new Error("分割処理を停止しました。");
        progress.textContent=parts.length>1 ? `作成中　${i+1} / ${parts.length} 部` : "";
        const result=await requestPart(context,parts[i]);
        Object.assign(completed[i],result);
        await checkpoint();
      }
      const incomplete=completed.some(x=>x.incomplete);
      const text=diaryMarkdown(parts,completed,marks);
      await checkpoint(text);
      if (!incomplete) session.jobId=null;
      if (session===getSession()) {
        session.diaryCreated=true;
        diaryText=text;
        if (incomplete) showWarn("作業日記が途中で切れました。もう一度つくれます。",15000);
        ui.diaryText.textContent=text;
        ui.diaryBox.classList.remove("hidden");
        progress.textContent=parts.length>1 ? `${parts.length} 部を1つの日記にまとめました。` : "";
      }
      const where = await saveTextFile("diary.md", text+"\n", {fallbackDownload:true,session});
      noteSaved(`${session.name}/diary.md（${where.join("・")}${incomplete?"・途中まで":""}）`);
      if (session===getSession() && db) progress.textContent+=" 控えを端末の作業履歴に保存しました。";
    } catch(e) {
      session.diaryFailed=true;
      const done=completed.filter(r=>r.text&&!r.incomplete).length;
      const message=e.message+(done?` ${done} 部を保持中です。このタブでもう一度作成すると続きから再開します。`:"");
      if (session===getSession()) {
        ui.status.textContent="日記を作れませんでした："+message;
        progress.textContent=message;
      } else noteSaved(session.name+" の日記を作れませんでした："+e.message);
    } finally {
      void refreshLimits();
      session.writingDiary=false;
      if (session===getSession()) {
        stop.hidden=true;
        ui.makeDiary.disabled=!transcript.records.some(r=>r.who!=="note");
        ui.makeDiary.textContent="作業日記をつくる";
      }
    }
  }
  ui.copyDiary.onclick = async () => {
    const session = getSession();
    try {
      await navigator.clipboard.writeText(diaryText);
      if (session === getSession()) ui.copyDiary.textContent = "コピーしました";
    } catch { if (session === getSession()) showWarn("日記をコピーできませんでした。"); }
  };

  return { beginSession };
}
