export function createTextSaves({ Date, setTimeout }, {
  ui, S, val, getSession, transcript, storage, saveState, network, pendingFiles,
  diagnostics, log, showWarn
}) {
  const { downloadText, writeLocalText } = storage;
  const { unsaved, updateSaveState, reportSave, trackSave } = saveState;
  const { storeFetch, transfer, whenOnline, reasonFor } = network;
  const { stagePending, noteSaved, offerDownload, rescueKey, cleanUploaded, listPending, saveDrafts } = pendingFiles;

  S.autoText.addEventListener("change", () => {
    const currentSession = getSession();
    if (!currentSession || currentSession.ended) return;
    currentSession.autoText = val("autoText");
    if (currentSession.autoText) {
      if (currentSession.spoken > currentSession.kept) unsaved.add(currentSession);
      saveDrafts(currentSession);
    } else {
      unsaved.delete(currentSession);
      currentSession.draftVersion = 0;
      const draft = currentSession.textJournals?.get("transcript.md");
      if (draft) void trackSave(draft.close(true));
    }
    updateSaveState();
  });

  function autoSave(now) {
    const currentSession = getSession();
    if (currentSession?.autoText && !currentSession.ended) {
      const { root, r2, version, localSave, remoteSave } = currentSession;
      if ((root && localSave.saved < version && !localSave.pending && localSave.next <= now) ||
          (r2 && remoteSave.saved < version && !remoteSave.pending && remoteSave.next <= now)) void saveTranscript();
    }
  }

  // 同じ内容で上書きできる文字ファイルだけを再試行する。
  // patient：会話がおわったあとの文字起こしと字幕は、通信が戻るまで待つ
  async function writeText(session, name, text, target, { patient = false } = {}) {
    const task = target === "R2" && patient ? transfer(session, name, null, text) : null;
    stagePending(task, text);
    let saved = false;
    try {
      const began = Date.now();
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          if (target === "R2") {
            const put = () => storeFetch(session, "put", name, { method: "POST", headers: { "Content-Type": "text/plain; charset=utf-8" }, body: text });
            await (patient ? whenOnline(put, { since: () => began, transfer: task }) : put());
          } else {
            await writeLocalText(session, name, text);
          }
          saved = true;
          reportSave(session, name, target, true);
          return target;
        } catch (e) {
          if (task?.cancelled) {
            session.results.set(name + " / R2", "送信中止");
            return "ダウンロード";
          }
          if (target === "フォルダ") diagnostics.fail("local",e,session,name);
          log(`save failed (attempt ${attempt})`);
          if (e.localTimeout || attempt === 3 || (patient && (e.temporary || e.network)) || (e.status < 500 && ![408, 429].includes(e.status))) {
            reportSave(session, name, target, e.uncertain ? null : false);
            const msg = e.localTimeout ? name + "：" + e.message : `${target} に ${name} を保存できませんでした。${reasonFor(e)}`;
            if (session === getSession()) showWarn(msg, 15000);
            else noteSaved(`${session.name} ${msg}`);
            return task?.received ? "ダウンロード" : null;
          }
          await new Promise(resolve => setTimeout(resolve, attempt * 500));
        }
      }
    } finally {
      if (task?.settle) await task.settle(saved);
      task?.finish();
    }
  }

  async function saveTextFile(name, text, { session, fallbackDownload = false, patient = false }) {
    const jobs = [];
    if (session.root) jobs.push(writeText(session, name, text, "フォルダ"));
    if (session.r2) jobs.push(writeText(session, name, text, "R2", { patient }));
    const where = (await Promise.all(jobs)).filter(Boolean);
    if (where.includes("フォルダ") && !where.includes("R2")) offerLocalText(session,name);
    if (!where.length && fallbackDownload) where.push(downloadText(session, name, text));
    return where;
  }

  // 保存先ごとに書き込みを直列化。書き込み中に増えた発言は次の保存に残す。
  function saveQueue(interval) {
    return { interval, saved: 0, pending: 0, next: 0, tail: Promise.resolve() };
  }

  function offerLocalText(session,name) {
    if (!session.r2) return;
    pendingFiles.offerLocal(session,name,async file=>{
      const text=await file.text();
      await retryText(session,name,text,()=>{})();
    });
  }
  function retryText(session, name, text, done) {
    if (!session.r2) return;
    return async () => {
      const queue = name === "transcript.md" && session.remoteSave;
      if (queue && queue.pending) throw new Error("文字起こしの保存が終わるまでお待ちください。");
      const send = () => network.resendText(session,name,text);
      const upload = queue ? queue.tail.then(send) : send();
      if (queue) {
        queue.pending++;
        queue.tail = upload.catch(() => {});
      }
      try {
        await upload;
        await clearPending(session, name);
        done();
        session.results.delete(name + " / 端末");
        reportSave(session, name, "R2", true);
      } finally { if (queue) queue.pending--; }
    };
  }
  function keepText(session, version) {
    session.kept = Math.max(session.kept, version);
    if (session.kept >= session.spoken) unsaved.delete(session);
  }
  function saveTranscript(mode = "auto") {
    return trackSave(writeTranscript(mode));
  }
  async function writeTranscript(mode) {
    const session = getSession();
    if (!session || !transcript.records.length) return;
    const { version } = session;
    const jobs = [];
    let text;
    function enqueue(queue, target) {
      if (mode !== "manual" && queue.saved >= version) return;
      if (mode === "auto" && (queue.pending || Date.now() < queue.next)) return;
      text ??= transcript.transcriptMarkdown();
      queue.pending++;
      queue.next = Date.now() + queue.interval;
      const write = queue.tail.then(async () => {
        try {
          if (mode !== "manual" && queue.saved >= version) return target;
          const result = await writeText(session, "transcript.md", text, target, { patient: mode === "final" });
          if (result) { queue.saved = version; keepText(session, version); }
          return result;
        } finally { queue.pending--; }
      });
      // 今回の例外は呼び出し元に返し、次の保存は独立して実行する。
      queue.tail = write.catch(() => {});
      jobs.push(write);
    }
    if (session.root) enqueue(session.localSave, "フォルダ");
    if (session.r2) enqueue(session.remoteSave, "R2");
    if (!jobs.length && mode === "auto") return;
    text ??= transcript.transcriptMarkdown();
    const where = (await Promise.all(jobs)).filter(Boolean);
    // 最後の版が自動保存済みの場合、終了時の書き込みは省略される。
    if (mode === "final" && session.remoteSave.saved >= version)
      await session.textJournals?.get("transcript.md")?.close("sent");
    if (!where.length && mode === "manual") { where.push(downloadText(session, "transcript.md", text)); keepText(session, version); }
    // 会話がおわってもどこにも残せていなければ、次の会話を始めても受け取れるように渡す
    if (mode === "final" && session.synced?.has("transcript.md")) keepText(session, version);
    if (mode === "final" && session.localSave.saved >= version && session.remoteSave.saved < version)
      offerLocalText(session,"transcript.md");
    if (mode === "final" && session.kept < session.spoken && !session.offeredText) {
      unsaved.add(session);
      session.offeredText = true;
      offerDownload(`${session.name} の文字起こし（まだ保存されていません）`, () => { downloadText(session, "transcript.md", text); keepText(session, version); },
        retryText(session, "transcript.md", text, () => keepText(session, version)),
        session.keepPending && rescueKey(session, "transcript.md"), () => keepText(session, version));
      if (session === getSession()) showWarn("文字起こしはまだ保存されていません。「保存したもの」からダウンロードしてください。", 20000);
    }
    if (mode !== "auto" && where.length) noteSaved(`transcript.md（${where.join("・")}）`);
  }
  ui.saveText.onclick = () => saveTranscript("manual");
  async function clearPending(session, file) {
    if (!session.keepPending) return;
    await cleanUploaded(rescueKey(session, file));
    await listPending();
  }

  return {
    createQueues: () => ({ localSave: saveQueue(30_000), remoteSave: saveQueue(60_000) }),
    autoSave, saveTranscript, saveTextFile, retryText, clearPending
  };
}
