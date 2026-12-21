import { createPendingBatch } from "./pending-batch.mjs";

export function createPendingView(browser, {
  $, state, store, integrity, folderStamp, rescueStatus, rescueError, reasonFor,
  trackSave, restorePending
}) {
  const { window, document, navigator, Date, Option, Blob } = browser;
  const { rescueLock, rescueAvailable, sentHere } = store;
  const {
    ChecksumUnavailable, checkRecordingContents, partialSnapshot, recordingFormatError,
    recordingStructure, sameLegacy, samePartialState, textProblem
  } = integrity;

  function pendingSize(bytes) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KiB";
    return (bytes / 1048576).toFixed(1) + " MiB";
  }
  function pendingTime(stamp) {
    return stamp.replace(/^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)$/, "$1/$2/$3 $4:$5:$6");
  }
  function checkProgress(status, label, bar, index = 0) {
    status.textContent = label;
    let lastPercent = -1;
    return (done,total) => {
      const percent = Math.floor(done / total * 100);
      if (percent === lastPercent) return;
      lastPercent = percent;
      if (bar) bar.value = index + done / total;
      status.textContent = label + " ・ " + pendingSize(done) + " / " + pendingSize(total) + "（" + percent + "%）";
    };
  }
  function pendingCleanupMessage(count) {
    return " 送信後に端末の控え " + count + " 件を削除しませんでした。再送前に一覧と R2 の内容を確認してください。";
  }
  const pendingActions = {preview:"プレビュー",download:"ダウンロード",send:"R2に再送信",delete:"端末から削除"};
  async function checkLegacyAction(item, legacy, action, batch) {
    if (!(item.legacy instanceof Blob && legacy instanceof Blob))
      return sameLegacy(item.legacy,legacy,batch);
    return withFileCheck(item,action,batch,check=>sameLegacy(item.legacy,legacy,check));
  }
  async function withFileCheck(item, action, batch, run) {
    if (batch) return run(batch);
    const controller = new AbortController();
    // 復元一覧の再描画や絞り込みで停止ボタンが消えないよう、一覧とは別に表示する。
    const panel = document.createElement("div");
    const status = document.createElement("span");
    status.setAttribute("role","status");
    const label = "照合中（" + pendingActions[action] + "） ・ " + item.identity + " ・ " + item.key[2];
    const bar = document.createElement("progress");
    bar.setAttribute("aria-label",label);
    bar.value = 0;
    const stop = document.createElement("button");
    stop.textContent = "照合を停止";
    stop.setAttribute("aria-label",label + " ・ 照合を停止");
    stop.onclick = () => {
      stop.disabled = true;
      controller.abort();
    };
    panel.append(status,bar,stop);
    $("rescueChecks").append(panel);
    try {
      const result = await run({controller,report:checkProgress(status,label,bar)});
      controller.signal.throwIfAborted();
      return result;
    } catch (e) {
      if (controller.signal.aborted)
        throw new Error(item.key[2] + " の照合を停止しました。「" + pendingActions[action] + "」は実行していません。");
      throw e;
    } finally {
      panel.remove();
    }
  }
  async function checkTextAction(data,action) {
    let problem;
    try { problem = await textProblem(data); }
    catch (e) {
      if (!(e instanceof ChecksumUnavailable)) throw e;
      problem = e.message;
    }
    if (!problem) return;
    const warning = problem + "。破損の可能性があります。";
    if (action === "download" && typeof data?.text === "string" &&
        window.confirm(warning + "端末に残る内容をそのままダウンロードしますか？")) return;
    throw new Error(warning + "端末の控えは残っています。");
  }
  let pendingRefresh;
  // 選択は現在表示中の確定版だけ。再描画時も同じ版の選択だけを引き継ぐ。
  const pendingChoices = new WeakMap();
  const diagnosticItems = new WeakMap();
  let diagnosis = null;
  const selectionKey = "tab-coach-pending-selection-v1";
  let restoredVersions = null;
  // 初回の一覧取得が終わるまでは、online などのイベントで選択を消さない。
  function readSelection() {
    try {
      const saved = JSON.parse(window.sessionStorage.getItem(selectionKey));
      if (Array.isArray(saved?.versions) && saved.prefix === state.storePrefix) {
        $("rescueSmallFirst").checked = saved.smallFirst === true;
        return new Set(saved.versions);
      }
    } catch { /* 保存を拒否された場合や壊れたデータは無視する。 */ }
    return new Set();
  }
  function rememberSelection(selected) {
    if (!restoredVersions) return;
    const versions = selected.filter(item => item.copyId).map(item => item.version);
    restoredVersions = new Set(versions.filter(version => restoredVersions.has(version)));
    const notice = $("rescueRestored");
    notice.hidden = !restoredVersions.size || uploads.active;
    notice.textContent = notice.hidden ? "" :
      `前回の選択を ${restoredVersions.size} 件復元しました。送信前に対象を確認してください。`;
    try {
      const storage = window.sessionStorage;
      if (!versions.length) storage.removeItem(selectionKey);
      else storage.setItem(selectionKey, JSON.stringify({
        prefix:state.storePrefix, versions, smallFirst:$("rescueSmallFirst").checked
      }));
    } catch {
      // 容量不足でも古い選択を次回に残さない。
      try { window.sessionStorage.removeItem(selectionKey); } catch {}
    }
  }
  function visibleChoices() {
    return [...$("rescueList").children].filter(row => !row.hidden && pendingChoices.has(row))
      .map(row => pendingChoices.get(row));
  }
  function plannedUploads(choices = visibleChoices()) {
    const selected = choices.filter(item => item.box.checked);
    if ($("rescueSmallFirst").checked) selected.sort((a,b) => a.bytes - b.bytes);
    return selected;
  }
  function uploadLabel(item) {
    return item.key[2] + "（" + pendingSize(item.bytes) + "）";
  }
  function showUploadPlan(selected) {
    const plan = $("rescuePlan");
    const order = $("rescueOrder");
    plan.hidden = !selected.length || uploads.active;
    order.replaceChildren();
    if (plan.hidden || !plan.open) return;
    selected.forEach((item,index) => {
      const row = document.createElement("li");
      const detail = document.createElement("small");
      detail.textContent = item.identity;
      const remove = document.createElement("button");
      remove.textContent = "選択解除";
      remove.setAttribute("aria-label",item.identity + " " + item.key[2] + " の選択解除");
      remove.onclick = () => {
        if (uploads.active) return;
        item.box.checked = false;
        updateChoices();
        const next = order.children[index] || order.lastElementChild;
        (next?.querySelector("button") || $("rescueAll")).focus();
      };
      row.append(remove,uploadLabel(item),detail);
      order.append(row);
    });
  }
  $("rescuePlan").ontoggle = () => showUploadPlan(plannedUploads());
  $("rescueClear").onclick = () => {
    if (uploads.active) return;
    for (const item of visibleChoices()) item.box.checked = false;
    updateChoices();
    $("rescueAll").focus();
  };
  function updateChoices() {
    const choices = visibleChoices();
    const selected = plannedUploads(choices);
    showUploadPlan(selected);
    rememberSelection(selected);
    const all = $("rescueAll");
    all.checked = !!choices.length && selected.length === choices.length;
    all.indeterminate = selected.length > 0 && !all.checked;
    $("rescueTools").hidden = !choices.length;
    const offline = navigator.onLine === false;
    $("rescueOffline").hidden = !offline || !choices.length || uploads.active;
    $("rescueSend").disabled = offline || !selected.length || uploads.active || !!diagnosis;
    $("rescueSelected").textContent = selected.length + " 件選択 ・ " +
      pendingSize(selected.reduce((sum, item) => sum + item.bytes, 0));
  }
  $("rescueSmallFirst").onchange = updateChoices;
  $("rescueAll").onchange = () => {
    for (const item of visibleChoices()) item.box.checked = $("rescueAll").checked;
    updateChoices();
  };
  function sessionLabel(folder) {
    return pendingTime(folder.slice(0,15)) + (folder.length > 16 ? " #" + folder.slice(16,22) : "");
  }
  function updateSessionFilter(rows) {
    const folders = new Set(rows.map(row => row.key[1]));
    const select = $("rescueSession");
    const previous = select.value;
    select.replaceChildren(new Option("すべての会話", ""));
    for (const folder of folders) select.add(new Option(sessionLabel(folder),folder));
    select.value = folders.size > 1 && folders.has(previous) ? previous : "";
    $("rescueSessionLabel").hidden = folders.size < 2;
  }
  // 診断は現在の利用者の表示行だけを対象にし、1 件ずつロックして読み取る。
  async function inspectPending(item, check) {
    const {key, partial, copyId, updatedAt} = item;
    const signal = check.controller.signal;
    const changed = ["unknown","一覧と状態が変わりました。一覧を更新してください。"];
    const old = ["unknown","旧形式のため保存時のチェックサムがありません。"];
    const ok = partial ? ["limited","途中保存分のチェックサムは一致。確定版ではありません。"] :
      ["ok","保存時のチェックサムと一致しました。"];
    let data = await store.get(key);
    if ((data === undefined) !== partial) return changed;
    if (/\.(md|vtt)$/.test(key[2])) {
      if (partial) {
        data = await store.get([...key,0]);
        if (!samePartialState(item.partialState,partialSnapshot(data,0))) return changed;
      }
      if (data === undefined || data?.copyId !== copyId || data?.updatedAt !== updatedAt) return changed;
      const problem = await textProblem(data);
      if (problem) return [data?.unverified ? "unknown" : "broken",problem];
      if (!data?.checksummed && data?.sha256 === undefined) return old;
      return ok;
    }
    if (!partial) {
      const error = recordingFormatError(data);
      if (error) return ["broken",error];
      if (data instanceof Blob) return old;
      if (data.copyId !== copyId || data.updatedAt !== updatedAt) return changed;
    }
    const parts = await store.recordingParts(key);
    signal.throwIfAborted();
    const {bytes,error} = recordingStructure(data,parts);
    if (error) return ["broken",error];
    const result = await checkRecordingContents(item,data,parts,bytes,check);
    if (result.changed) return changed;
    if (result.missing) return ["unknown","保存時に一部の断片を照合できませんでした。"];
    if (result.old) return old;
    const {reason} = result;
    return reason ? ["broken",reason] : ok;
  }
  function resetDiagnosis() {
    diagnosis?.abort();
    diagnosis = null;
    $("diagnosisProgress").hidden = $("diagnoseStop").hidden = true;
    $("diagnosisStatus").textContent = "";
    $("rescueList").inert = uploads.active;
    for (const note of $("rescueList").querySelectorAll(".diagnostic")) note.remove();
  }
  $("diagnoseStop").onclick = () => diagnosis?.abort();
  $("diagnose").onclick = async () => {
    if (diagnosis || uploads.active) return;
    const rows = [...$("rescueList").children].filter(row=>!row.hidden);
    if (!rows.length) return;
    resetDiagnosis();
    const controller = diagnosis = new AbortController();
    const status = $("diagnosisStatus"), bar = $("diagnosisProgress");
    const counts = {ok:0,limited:0,broken:0,unknown:0};
    let done = 0;
    $("diagnose").disabled = $("rescueSend").disabled = $("rescueList").inert = true;
    bar.hidden = $("diagnoseStop").hidden = false;
    bar.max = rows.length;
    bar.value = 0;
    try {
      for (const row of rows) {
        const item = diagnosticItems.get(row);
        const label = `診断中 ${done+1} / ${rows.length} 件 ・ ${item.key[2]}`;
        const check = {controller,report:checkProgress(status,label,bar,done)};
        let result;
        try {
          result = await navigator.locks.request(rescueLock(item.key),{ifAvailable:true}, lock =>
            lock ? inspectPending(item,check) : ["unknown","使用中です。処理の終了後に再診断してください。"]);
        } catch (e) {
          result = ["unknown",e instanceof ChecksumUnavailable ? e.message : "端末の控えを読み取れません。一覧を更新して再試行してください。"];
        }
        if (controller.signal.aborted) break;
        const [kind,message] = result;
        counts[kind]++;
        const note = document.createElement("small");
        note.className = "diagnostic";
        note.dataset.result = kind;
        note.textContent = (kind === "broken" ? "不一致 ・ " : kind === "unknown" ? "確認不可 ・ " : "") + message;
        row.append(note);
        bar.value = ++done;
      }
    } finally {
      if (diagnosis === controller) {
        diagnosis = null;
        $("rescueList").inert = $("diagnose").disabled = false;
        bar.hidden = $("diagnoseStop").hidden = true;
        status.textContent = (controller.signal.aborted ? "診断を停止" : "診断完了") +
          `（${done} / ${rows.length} 件） 一致 ${counts.ok} 件 ・ 途中保存分のみ一致 ${counts.limited} 件 ・ 不一致 ${counts.broken} 件 ・ 確認不可 ${counts.unknown} 件` +
          (counts.broken ? "　不一致の控えは削除せず、元の保存先も確認してください。" : "");
        updateChoices();
      }
    }
  };

  function filterPending() {
    resetDiagnosis();
    const rows = [...$("rescueList").children];
    const kind = $("rescueFilter").value || "all";
    const type = $("rescueType").value || "all";
    const folder = $("rescueSession").value;
    let count = 0, bytes = 0, total = 0;
    for (const row of rows) {
      const matchesType = type === "all" || type === row.dataset.type ||
        (type === "text" && ["vtt","md"].includes(row.dataset.type));
      const matchesKind = kind === "all" || (kind === "local" && row.dataset.local) || row.dataset.kind === kind || (kind === "unverified" && row.dataset.unverified);
      row.hidden = !matchesType || !matchesKind || (!!folder && row.dataset.folder !== folder);
      total += Number(row.dataset.bytes);
      if (row.hidden) {
        const item = pendingChoices.get(row);
        if (item) item.box.checked = false;
        continue;
      }
      count++;
      bytes += Number(row.dataset.bytes);
    }
    $("rescueTotal").textContent = `全 ${rows.length} 件 ・ 合計 ${pendingSize(total)}` +
      (kind === "all" && type === "all" && !folder ? "" : `　表示中 ${count} 件 ・ ${pendingSize(bytes)}`);
    $("rescueEmpty").hidden = count > 0;
    $("diagnose").disabled = !count || uploads.active;
    updateChoices();
  }
  $("rescueSession").onchange = $("rescueFilter").onchange = $("rescueType").onchange = filterPending;
  $("rescueRefresh").onclick = () => listPending();
  function cancelPendingRefresh() {
    pendingRefresh?.abort();
    pendingRefresh = null;
    $("rescueRefreshInfo").hidden = true;
    $("rescueRefreshStop").hidden = false;
    $("rescueRefreshStatus").textContent = "";
  }
  $("rescueRefreshStop").onclick = () => {
    cancelPendingRefresh();
    $("rescueRefreshInfo").hidden = false;
    $("rescueRefreshStop").hidden = true;
    $("rescueRefreshStatus").textContent = "照合を停止しました。更新前の一覧を表示しています。";
    $("rescueRefresh").focus();
  };
  $("showSent").onclick = () => {
    $("rescueType").value = "all";
    $("rescueSession").value = "";
    $("rescueFilter").value = "sent";
    filterPending();
    $("rescueFilter").focus();
  };
  async function listPending() {
    const remote = state.storeEnabled && state.storePrefix;
    if (uploads.active || !rescueAvailable || (!remote && !state.owner)) return;
    cancelPendingRefresh();
    const controller = pendingRefresh = new AbortController();
    try {
      let {rows,skipped} = remote ? await store.index(remote) : {rows:[],skipped:0};
      if (state.owner) {
        const local = await store.index("pc:"+state.owner);
        rows.push(...local.rows);
        skipped += local.skipped;
      }
      if (controller.signal.aborted) return;
      // 会話単位で新しい順、同じ会話はファイル名順にまとめる。
      rows.sort((a,b) => b.key[1].localeCompare(a.key[1]) || a.key[2].localeCompare(b.key[2], "ja", {numeric:true}));
      const previous = new Map();
      for (const li of $("rescueList").children) {
        const item = pendingChoices.get(li);
        if (item) previous.set(item.version,item);
      }
      for (const row of rows) {
        row.version = JSON.stringify([row.key,row.updatedAt,row.bytes,row.copyId]);
      }
      // 照合中に選択された旧形式も確認する。解除された動画は次の読み取りを行わない。
      const remaining = new Set(rows.filter(row => !row.copyId && !row.partial && !row.sent && previous.has(row.version)));
      let compared;
      do {
        compared = false;
        for (const row of remaining) {
          const old = previous.get(row.version);
          if (!old.box.checked) continue;
          compared = true;
          const status = $("rescueRefreshStatus");
          const label = "一覧を照合中 ・ " + row.key[2];
          const video = row.legacy instanceof Blob;
          if (video) $("rescueRefreshInfo").hidden = false;
          const same = await sameLegacy(old.legacy,row.legacy,{
            controller,
            skip:() => !old.box.checked,
            report:video ? checkProgress(status,label) : undefined
          });
          if (controller.signal.aborted) return;
          if (!old.box.checked) continue;
          remaining.delete(row);
          if (!same) previous.delete(row.version);
        }
      } while (compared && remaining.size);
      updateSessionFilter(rows);
      const list = $("rescueList");
      restoredVersions ??= readSelection();
      list.replaceChildren();
      $("rescueIndexNotice").textContent = skipped ?
        "保存先または管理情報を読み取れないデータが " + skipped + " 件あります。一覧と再送の対象から外し、端末に残しています。" : "";
      $("rescueBox").hidden = !rows.length && !skipped;
      const sentCount = rows.filter(row => row.sent).length;
      $("showSent").hidden = !sentCount;
      if (!sentCount && $("rescueFilter").value === "sent") $("rescueFilter").value = "all";
      $("cleanupNotice").textContent = sentCount ? `R2 送信済みの控えが端末に ${sentCount} 件残っています。内容を確認して「端末から削除」を押してください。` +
        (rows.some(row => sentHere(row.key,row.copyId)) ? " 送信済みの印はこのタブだけで有効です。再読み込み前に確認してください。" : "") : "";
      for (const {key, partial, partialState, bytes, updatedAt, sent, copyId, legacy, version, unverified} of rows) {
        const [, folder, file] = key;
        const li = document.createElement("li");
        const pc = key[0].startsWith("pc:");
        if (pc) li.dataset.local = "true";
        const kind = sent ? "sent" : partial ? (/\.(vtt|md)$/.test(file) ? "draft" : "partial") : pc ? "local" : unverified ? "unverified" : "ready";
        if (unverified) li.dataset.unverified = "true";
        li.dataset.folder = folder;
        li.dataset.kind = kind;
        li.dataset.type = file.endsWith(".vtt") ? "vtt" : file.endsWith(".md") ? "md" : "video";
        li.dataset.bytes = String(bytes);
        const title = document.createElement("strong");
        const suffix = {sent:"（R2送信済み）", draft:"（下書き）", partial:"（未完了・再生できない場合があります）", ready:""};
        title.textContent = (pc ? "PC用・" : "") + file + (suffix[kind] || "") + (unverified === "text" ? "（照合不可）" : unverified ? "（照合不可・断片 " + unverified + "）" : "");
        const details = document.createElement("small");
        const identity = "会話開始 " + sessionLabel(folder);
        const modified = updatedAt ? " ・ 更新 " + pendingTime(folderStamp(new Date(updatedAt))) : "";
        details.textContent = identity + modified;
        const size = document.createElement("span");
        size.textContent = pendingSize(bytes);
        const item = {key, partial, partialState, bytes, updatedAt, copyId, identity, legacy, version, row:li};
        diagnosticItems.set(li,item);
        if (kind === "ready") {
          const box = document.createElement("input");
          box.type = "checkbox";
          box.setAttribute("aria-label", identity + " " + file + " を再送信対象に選択");
          item.box = box;
          box.checked = previous.get(version)?.box.checked || (!!copyId && restoredVersions.has(version));
          box.onchange = updateChoices;
          pendingChoices.set(li, item);
          const label = document.createElement("label");
          label.append(box, title);
          li.append(label);
        } else li.append(title);
        li.append(size, details);
        const target = details.textContent + "\n" + file + "（" + size.textContent + "）";
        const actions = document.createElement("div");
        for (const [action, label] of Object.entries(pendingActions)) {
          if ((kind !== "ready" && action === "send") || (unverified && action === "preview")) continue;
          const button = document.createElement("button");
          button.textContent = label;
          button.onclick = async () => {
            if (uploads.active || diagnosis) return;
            if (action === "delete" && !window.confirm(target + " の一時保存を端末から削除しますか？")) return;
            if (action === "send" && !window.confirm(target + " を元の保存先に再送信しますか？同名のファイルは上書きされます。")) return;
            for (const b of actions.children) b.disabled = true;
            rescueStatus.textContent = file + " を確認しています…";
            try {
              await trackSave(uploads.withPendingLocks([item], () => restorePending(item, action)));
            } catch (e) { rescueStatus.textContent = reasonFor(e); }
            finally { for (const b of actions.children) b.disabled = false; }
          };
          actions.append(button);
        }
        li.append(actions);
        list.append(li);
      }
      filterPending();
    } catch (e) {
      if (!controller.signal.aborted) rescueError(e);
    } finally {
      if (pendingRefresh === controller) cancelPendingRefresh();
    }
  }

  const uploads = createPendingBatch(browser, {
    $, store, integrity, rescueStatus, reasonFor, trackSave, restorePending,
    isDiagnosing: () => !!diagnosis, cancelPendingRefresh, plannedUploads, uploadLabel,
    updateChoices, pendingSize, pendingCleanupMessage, checkProgress, filterPending, listPending
  });

  return {
    listPending, pendingSize, pendingCleanupMessage, checkProgress,
    checkLegacyAction, checkTextAction, withFileCheck,
    get batchActive() { return uploads.active; }
  };
}
