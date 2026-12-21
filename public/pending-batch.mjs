export function createPendingBatch(browser, {
  $, store, integrity, rescueStatus, reasonFor, trackSave, restorePending,
  isDiagnosing, cancelPendingRefresh, plannedUploads, uploadLabel, updateChoices,
  pendingSize, pendingCleanupMessage, checkProgress, filterPending, listPending
}) {
  const { window, navigator } = browser;
  const { rescueLock } = store;
  const { sameLegacy, textProblem, verifyRecording } = integrity;
  let rescueBatch = null;
  // 送信順にかかわらず同じ順で確保する。競合時は待たず、取得済みのロックも解放する。
  function withPendingLocks(items, run, signal) {
    const targets = items.map(item => ({item, name:rescueLock(item.key)}));
    targets.sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    async function acquire(index) {
      signal?.throwIfAborted();
      if (index === targets.length) return run();
      const {item,name} = targets[index];
      return navigator.locks.request(name, {ifAvailable:true}, lock => {
        if (!lock) throw new Error(item.identity + " ・ " + item.key[2] +
          " は別の処理で使用中です。処理が終わってからもう一度お試しください。");
        // 内側の処理が完了または失敗するまで、外側のロックを保持する。
        return acquire(index+1);
      });
    }
    return acquire(0);
  }
  function batchControls(active) {
    $("diagnose").disabled = active;
    $("rescueType").disabled = $("rescueSmallFirst").disabled = active;
    $("rescueSession").disabled = $("rescueFilter").disabled = $("rescueRefresh").disabled = $("rescueAll").disabled = active;
    $("rescueList").inert = active;
    $("showSent").disabled = active;
    $("rescueSend").hidden = active;
    $("rescueStop").hidden = !active;
    $("rescueStop").disabled = false;
    $("rescueProgress").hidden = !active;
    updateChoices();
  }
  function stopBatch(reason) {
    if (!rescueBatch || rescueBatch.stop) return;
    rescueBatch.stop = reason;
    $("rescueStop").disabled = true;
    if (!rescueBatch.sending) rescueBatch.controller.abort();
    rescueStatus.textContent = (reason === "offline" ? "オフラインを検知しました。" : "") +
      (rescueBatch.sending ? "現在のファイルの処理後に停止します。" : "照合を停止しています…");
  }
  function showBatchCheck(batch, item, index, phase) {
    batch.sending = false;
    $("rescueStop").textContent = "照合を停止";
    const bar = $("rescueProgress");
    bar.setAttribute("aria-label",phase + "の進捗");
    bar.value = index;
    const label = phase + " " + (index+1) + " / " + bar.max + " 件 ・ " + item.key[2];
    batch.report = checkProgress(rescueStatus,label,bar,index);
  }
  $("rescueStop").onclick = () => stopBatch("manual");
  window.addEventListener("offline", () => {
    stopBatch("offline");
    updateChoices();
  });
  window.addEventListener("online", updateChoices);
  $("rescueSend").onclick = async () => {
    if (rescueBatch || isDiagnosing() || navigator.onLine === false) return;
    const selected = plannedUploads();
    if (!selected.length) return;
    const smallFirst = $("rescueSmallFirst").checked;
    const sessions = new Set(selected.map(item => item.key[1]));
    const preview = selected.slice(0,5).map((item,index) =>
      (index+1) + ". " + uploadLabel(item) + "　" + item.identity);
    if (selected.length > preview.length)
      preview.push("ほか " + (selected.length - preview.length) + " 件。全件はキャンセルして「送信予定と順番を確認」で確認できます。");
    const bytes = selected.reduce((sum, item) => sum + item.bytes, 0);
    const prompt = selected.length + " 件（" + pendingSize(bytes) + "）を元の保存先に再送信しますか？" +
      "\n送信順　" + (smallFirst ? "容量の小さい順" : "一覧の順") +
      " ・ " + sessions.size + " 会話\nR2 の同名ファイルは上書きされます。\n\n" + preview.join("\n");
    if (!window.confirm(prompt)) return;
    const batch = rescueBatch = {stop:false, controller:new AbortController(), sending:false};
    cancelPendingRefresh();
    const progress = $("rescueProgress");
    progress.max = selected.length;
    progress.value = 0;
    batchControls(true);
    let sent = 0, sentBytes = 0, checking = true, kept = 0;
    batch.startUpload = item => {
      batch.controller.signal.throwIfAborted();
      batch.sending = true;
      $("rescueStop").textContent = "このファイルの後で停止";
      progress.setAttribute("aria-label","再送信が完了したファイル数");
      progress.value = sent;
      rescueStatus.textContent = `再送信中 ${sent + 1} / ${selected.length} 件 ・ ${uploadLabel(item)} ・ 完了 ${pendingSize(sentBytes)} / ${pendingSize(bytes)}`;
    };
    try {
      $("rescueStop").textContent = "照合を停止";
      progress.setAttribute("aria-label","事前照合の進捗");
      rescueStatus.textContent = `送信予定の ${selected.length} 件が使用中でないか確認しています…`;
      await trackSave(withPendingLocks(selected, async () => {
        rescueStatus.textContent = `送信予定の ${selected.length} 件を端末の控えと照合しています…`;
        const checks = await store.checkBatch(selected, batch.controller.signal);
        for (const [index,check] of checks.entries()) {
          batch.controller.signal.throwIfAborted();
          if (check.text !== undefined) {
            check.broken = await textProblem(check.text);
            batch.controller.signal.throwIfAborted();
          }
          if (check.parts) {
            showBatchCheck(batch,check.item,index,"事前照合");
            check.broken = await verifyRecording(check.parts,check.item.bytes,batch);
            check.parts = null;
          }
          if (!check.reason && !check.broken && !check.item.copyId) {
            showBatchCheck(batch,check.item,index,"事前照合");
            if (check.legacy === null) check.broken = "録画の断片が不足しているか、サイズが一致しません";
            else if (!await sameLegacy(check.item.legacy,check.legacy,batch)) check.reason = "保存内容が更新されました";
          }
        }
        const broken = checks.filter(check => check.broken);
        if (broken.length) {
          for (const check of broken) check.item.box.checked = false;
          const {item,broken:reason} = broken[0];
          throw new Error(`${item.identity} ・ ${item.key[2]} の${reason}。該当する ${broken.length} 件の選択を解除しました。端末の控えは残っています。`);
        }
        const changed = checks.filter(check => check.reason);
        if (changed.length) {
          const {item,reason} = changed[0];
          throw new Error(`${changed.length} 件に変更があります。${item.identity} ・ ${item.key[2]} は${reason}。一覧を確認してください。`);
        }
        checking = false;
        for (const item of selected) {
          if (navigator.onLine === false) stopBatch("offline");
          if (batch.stop) break;
          showBatchCheck(batch,item,sent,"送信前の再確認");
          if (await restorePending(item, "send",batch) === false) kept++;
          sentBytes += item.bytes;
          progress.value = ++sent;
          item.box.checked = false;
          item.row.remove();
          filterPending();
        }
      }, batch.controller.signal));
      rescueStatus.textContent = sent === selected.length ? `${sent} 件の再送信が完了しました。` :
        `再送信を停止しました。送信済み ${sent} 件 ・ 未送信 ${selected.length - sent} 件（${pendingSize(bytes - sentBytes)}）`;
    } catch (e) {
      if (batch.controller.signal.aborted) {
        rescueStatus.textContent = `照合を停止しました。送信済み ${sent} 件 ・ 未送信 ${selected.length - sent} 件（${pendingSize(bytes - sentBytes)}）。選択を残しました。`;
      } else if (checking) {
        rescueStatus.textContent = "事前確認で停止しました。今回は1件も送信していません。" + reasonFor(e);
      } else {
        const failed = selected[sent];
        rescueStatus.textContent = `再送信を停止しました。送信済み ${sent} / ${selected.length} 件（${pendingSize(sentBytes)} / ${pendingSize(bytes)}）。 ${failed.identity} ・ ${failed.key[2]}　${reasonFor(e)}`;
      }
    } finally {
      if (kept) rescueStatus.textContent += pendingCleanupMessage(kept);
      if (batch.stop === "offline" && sent < selected.length)
        rescueStatus.textContent += " 通信断を検知しました。接続を確認し、残りを手動で再送信してください。";
      rescueBatch = null;
      batchControls(false);
      // 中断直後に一覧を再取得すると、選択維持のため動画を最初から再照合してしまう。
      if (!batch.controller.signal.aborted) await listPending();
    }
  };

  return { withPendingLocks, get active() { return rescueBatch !== null; } };
}
