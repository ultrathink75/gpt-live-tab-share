export function createSaveState({ window, document }, {
  $, miniSave, getSession, duration, diagnostics, consumeRecovery
}) {
  const unsaved = new Set();   // まだ保存し終えていない録画と会話（ページを閉じる前に確かめる）
  let pending = 0,lastOpenFiles="",lastResults="";
  const errors = new Set();
  const uncertain = new Set();
  function totals() {
    let remote = 0, bytes = 0;
    for (const item of unsaved) {
      const queued = (item.r2?.bufBytes || 0) + (item.inFlight || 0);
      remote += queued;
      // 退避用の配列は書き込み待ちと同じ Blob を参照する。
      bytes += Math.max(item.backup ? item.bytes : 0, item.mem?.bytes || 0, queued, item.localBytes || 0, item.journal?.queued || 0);
    }
    return { remote, bytes };
  }
  // 短い録画の未送信分も、解放済みの 0.0 MiB と区別する。
  function queueMiB(bytes) {
    const value = (bytes/1048576).toFixed(1);
    return bytes > 0 && value === "0.0" ? "<0.1" : value;
  }
  function updateSaveState() {
    const currentSession = getSession();
    const { remote, bytes } = totals();
    const tasks = pending + [...unsaved].filter(x => x.file && !x.finished).length;
    const waiting = [...unsaved].filter(x => x.finished && x.mem?.bytes).length;
    $("queueInfo").textContent = `R2送信待ち ${queueMiB(remote)} MiB ・ 録画の保持量 ${queueMiB(bytes)} / 400 MiB`;
    const state = tasks ? "保存処理中 " + tasks + "件" : waiting ? `録画のダウンロード待ち ${waiting}件` :
      unsaved.size ? "未保存の記録あり" : currentSession?.saved ? "保存完了" : "保存待ちなし";
    const previous = [...errors].filter(id => !id.startsWith(currentSession?.name + "/")).length;
    const counts = [];
    if (errors.size > uncertain.size) counts.push(`保存エラー ${errors.size - uncertain.size}件`);
    if (uncertain.size) counts.push(`保存結果未確認 ${uncertain.size}件`);
    const failure = (previous === errors.size ? "前の会話で" : "") + counts.join(" ・ ");
    const summary = errors.size ? failure + (tasks || unsaved.size ? " ・ " + state : "") : state;
    if (!tasks && consumeRecovery()) {
      $("recoveryStatus").textContent = errors.size || unsaved.size ? "再試行を終了しました。未保存の項目を確認してください。" :
        "再試行を終了しました。保存先ごとの結果を確認してください。";
      if (!errors.size && !unsaved.size && currentSession && ![...currentSession.results.values()].includes("送信中止"))
        $("recoveryStatus").textContent = "通信が復旧し、保存待ちのファイルを保存しました。";
    }
    if (currentSession?.ownerChanged) $("recoveryStatus").textContent = "保存先が変わりました。元の利用者でログインし、未保存のファイルは「保存したもの」から再送信してください。";
    if ($("saveState").textContent !== summary) $("saveState").textContent = summary;
    $("saveState").classList.toggle("failure", !!errors.size);
    if ($("liveSave").textContent !== summary) $("liveSave").textContent = summary;
    if (miniSave.textContent !== summary) miniSave.textContent = summary;
    $("liveSave").classList.toggle("failure", !!errors.size);
    const openFiles=[...errors,...[...unsaved].map(item=>(item.session?.name||item.name)+"/"+(item.file||"文字起こし"))];
    const key=openFiles.join("\n");
    if (key!==lastOpenFiles) {
      lastOpenFiles=key;
      $("outstanding").hidden=!openFiles.length;
      $("outstandingList").replaceChildren(...openFiles.map(path=>{
        const li=document.createElement("li");
        li.textContent=path;
        return li;
      }));
    }
    renderResults(currentSession);
  }
  async function trackSave(job) {
    pending++; updateSaveState();
    try { return await job; } finally { pending--; updateSaveState(); }
  }
  function reportSave(session, name, target, ok) {
    if (ok) diagnostics.ok(target==="フォルダ" ? "local" : /\.(mp4|webm)$/.test(name) ? "mpu-complete" : "put",session,name);
    const id = session.name + "/" + name + "/" + target;
    session.results.set(name + " / " + target, ok ? "保存済み" : ok === null ? "保存結果未確認" : "保存エラー");
    if (ok === null) uncertain.add(id);
    else uncertain.delete(id);
    if (ok && target==="R2") session.localRetries?.get(name+" / R2")?.remove();
    if (ok) { session.saved = true; errors.delete(id); }
    else errors.add(id);
    updateSaveState();
  }
  function renderResults(currentSession) {
    if ($("results").hidden || !currentSession) return;
    const session = currentSession;
    $("resultTime").title = session.finalUsage;
    $("resultTime").textContent = `通話 ${session.elapsed} ・ 録画 ${duration(session.recorded)} ・ 概算 $${session.finalCost.toFixed(2)}`;
    const lines = [...session.results];
    for (const item of unsaved) {
      if (item.session === session && item.file && !item.finished && !item.offered) lines.push([item.file, "保存処理中"]);
    }
    if (session.kept < session.spoken) lines.push(["文字起こし", session.offeredText ? "ダウンロード待ち" : "未保存"]);
    if (!session.diaryCreated) lines.push(["作業日記", session.writingDiary ? "作成中" : session.diaryFailed ? "作成失敗" : "未作成"]);
    const key = JSON.stringify([session.name,lines,[...session.localRetries?.keys() ?? []]]);
    if (lastResults === key) return;
    lastResults = key;
    $("resultFiles").replaceChildren(...lines.map(([name, value]) => {
      const li = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = name;
      const result = document.createElement("span");
      result.className = "outcome";
      result.textContent = value;
      li.append(label, "　", result);
      const action=session.localRetries?.get(name);
      if (action && value==="保存エラー") {
        const button=document.createElement("button");
        button.textContent="R2に再送信";
        button.setAttribute("aria-label",name+" をPCからR2に再送信");
        button.onclick=()=>action.retry.click();
        li.append(button);
      }
      if (value === "保存済み") li.className = "saved";
      if (value === "保存エラー" || value === "保存結果未確認") li.className = "failure";
      return li;
    }));
  }
  // 保存し終えていない録画や文字起こしがあるときは、閉じる前に確かめる
  window.addEventListener("beforeunload", (e) => { if (pending || unsaved.size) { e.preventDefault(); e.returnValue = true; } });

  return { unsaved, errors, totals, queueMiB, updateSaveState, trackSave, reportSave };
}
