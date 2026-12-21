import {localCopy} from "./local-io.mjs";
import { createPendingIntegrity } from "./pending-integrity.mjs";
import { createPendingStore } from "./pending-store.mjs";
import { createPendingView } from "./pending-view.mjs";
import { createPendingPreview } from "./pending-preview.mjs";

export function createPending(browser, {
  $, ui, state, appFetch, buildVtt, diagnostics, download, errors, fmtTime, folderStamp,
  log, reasonFor, reportSave, resendText, trackSave, transcriptMarkdown, unsaved,
  updateSaveState, uploadRecording, vttTime
}) {
  const { window, document, navigator, Date, Blob, setTimeout } = browser;

  const integrity = createPendingIntegrity(browser);
  const {
    ChecksumUnavailable, checkRecordingContents, hasRecordingChecksum, joinRecording,
    partialSnapshot, pendingBytes, pendingText, recordingFormatError, recordingHashes,
    sameLegacy, samePartialRecording, samePartialState, textProblem
  } = integrity;
  const store = createPendingStore(browser, integrity);
  const {
    alreadySent, rememberSent, removePending, rescueAvailable, rescueKey,
    rescueLock
  } = store;

  let savedCount = 0;
  function noteSaved(text) {
    if (!savedCount++) ui.savedList.replaceChildren();
    const li = document.createElement("li");
    li.textContent = `${fmtTime(new Date())} ${text}`;
    ui.savedList.prepend(li);
    // 古いものから消す。ダウンロード待ちの項目は残す
    const old = [...ui.savedList.children].filter(x => !x.querySelector("button")).slice(30);
    for (const x of old) x.remove();
  }
  const pendingRetries = new Map();
  function offerLocal(session,name,send) {
    const snapshot=session.localFiles?.get(name);
    const id=name+" / R2";
    if (!snapshot || session.results.get(id)!=="保存エラー" || session.synced?.has(name)) return;
    const actions=session.localRetries ??= new Map();
    actions.get(id)?.remove();
    const remove=()=>actions.delete(id);
    const retry=async()=>{
      if (session.localFiles.get(name)!==snapshot || session.results.get(id)!=="保存エラー")
        throw new Error("保存状況が変わりました。最新の結果を確認してください。");
      const ctl=new AbortController();
      const timer=setTimeout(()=>ctl.abort(),15000);
      try {
        const res=await appFetch("/api/config",{cache:"no-store",signal:ctl.signal});
        const cfg=res.ok && await res.json();
        if (!cfg || cfg.storePrefix!==session.storePrefix || (session.owner && cfg.userId!==session.owner))
          throw new Error("元の利用者と R2 保存先を確認してください。");
      } finally { clearTimeout(timer); }
      const file=await localCopy(setTimeout,snapshot);
      if (session.localFiles.get(name)!==snapshot || session.results.get(id)!=="保存エラー")
        throw new Error("保存状況が変わりました。");
      await send(file);
      remove();
      updateSaveState();
    };
    const action=offerDownload(session.name+"/"+name+"（PC保存済み）",null,retry,
      session.keepPending && rescueKey(session,name),remove);
    actions.set(id,action);
    updateSaveState();
  }
  function offerDownload(label, onclick, resend, key, onSynced) {
    const lockName = key && rescueLock(key);
    if (!savedCount++) ui.savedList.replaceChildren();
    const li = document.createElement("li");
    li.textContent = `${fmtTime(new Date())} ${label} `;
    const btn = document.createElement("button");
    btn.textContent = "ダウンロード";
    btn.style.padding = "2px 8px";
    btn.onclick = () => {
      onclick();
      btn.onclick = null;
      pendingRetries.delete(lockName);
      li.remove();
      updateSaveState();
    };
    if (onclick) li.append(btn);
    if (resend) {
      const retry = document.createElement("button");
      retry.textContent = "R2に再送信";
      const release = () => {
        pendingRetries.delete(lockName);
        li.remove();
        onSynced();
      };
      const sendLocked = async () => {
        if (retry.disabled) throw new Error("再送信中です。");
        retry.disabled = true;
        retry.textContent = "再送信中…";
        try {
          await resend();
          pendingRetries.delete(lockName);
          li.remove();
          noteSaved(label.split("（")[0] + "（R2に再送信済み）");
          if (!errors.size && !unsaved.size) $("recoveryStatus").textContent = "再送信が完了しました。";
        } catch (e) {
          retry.disabled = false;
          retry.textContent = "R2に再送信";
          throw e;
        }
      };
      retry.onclick = async () => {
        if (retry.disabled) return;
        if (!onclick && !window.confirm(label+" を PC から R2 へ再送信しますか？同名のファイルは上書きされます。")) return;
        if (view.batchActive && lockName) {
          $("recoveryStatus").textContent = "まとめて再送信中です。完了までお待ちください。";
          return;
        }
        try {
          const send = lockName ? navigator.locks.request(lockName, { ifAvailable:true }, async lock => {
            if (!lock) throw new Error("ほかのタブで使用中です。");
            if (!pendingRetries.has(lockName)) return;
            const copy = localCopies.get(lockName);
            let sent, stored;
            try {
              sent = await alreadySent(key,copy?.id);
              if (copy) stored = await store.get(key);
            } catch {
              // 端末保存を拒否されたときもメモリからの手動再送は残す。
              if (sent || !window.confirm("端末の送信履歴を確認できません。R2 の同名ファイルを上書きして再送信しますか？")) return;
              if (pendingRetries.has(lockName)) return sendLocked();
              return;
            }
            if (!pendingRetries.has(lockName)) return;
            if (copy && stored && stored.copyId !== copy.id) {
              await listPending();
              throw new Error("別の版が保存されています。一覧を確認してください。");
            }
            if (sent) {
              if (copy && stored) acceptUpload(lockName, copy);
              await listPending();
              $("recoveryStatus").textContent = "R2送信済みのため再送信を止めました。端末の控えを確認してください。";
              return;
            }
            // 通知が届かなかった場合も、控えの削除だけで保存成功とは判断しない。
            if (copy && !stored && !window.confirm("端末の控えがありません。別のタブで送信した可能性があります。R2 の同名ファイルを上書きして再送信しますか？")) return;
            return sendLocked();
          }) : sendLocked();
          await trackSave(send);
        } catch (e) {
          $("recoveryStatus").textContent = "再送信できませんでした。" + reasonFor(e);
        }
      };
      if (lockName) pendingRetries.set(lockName, {sendLocked, release,local:!onclick});
      li.append(retry);
      ui.savedList.prepend(li);
      return {retry,remove:release};
    }
    ui.savedList.prepend(li);
  }
  // 送信待ちの退避は明示的に選んだタブだけ。フォルダのハンドルとは別のDBに置く。
  const rescueChoice = $("keepPending");
  const rescueStatus = $("rescueStatus");
  const persistStatus = $("persistStatus");
  const choices = [rescueChoice, $("keepLocalRecording")];
  let requesting = false;
  async function requestPersistence() {
    if (!choices.some(choice => choice.checked)) {
      persistStatus.textContent = "";
      return;
    }
    if (requesting) return;
    requesting = true;
    persistStatus.textContent = "保存データの保護を確認しています…";
    let message;
    try {
      const storage = navigator.storage;
      if (!storage?.persist) message = "このブラウザーでは保護を要求できません。";
      else message = await storage.persist()
        ? "このサイトの保存データは容量不足による自動削除から保護されています。手動で削除すると消えます。"
        : "保護は許可されませんでした。容量不足で一時保存が消える場合があります。";
    } catch {
      message = "保存データの保護を確認できませんでした。";
    } finally {
      requesting = false;
    }
    persistStatus.textContent = choices.some(choice => choice.checked) ? message : "";
  }
  for (const choice of choices) choice.addEventListener("change", requestPersistence);
  function rescueError(e) {
    diagnostics.fail("cache",e);
    log("pending");
    rescueStatus.textContent = "端末の一時保存を確認できません。空き容量とサイトの保存許可を確認し、未保存のファイルをダウンロードしてください。";
  }
  // タブ間で共有するのは確定した控えの識別子だけ。内容やファイル名は送らない。
  let pendingChannel;
  const localCopies = new Map();
  function rememberCopy(session, name, id) {
    const lock = rescueLock(rescueKey(session, name));
    localCopies.set(lock, {id, session:new WeakRef(session), name});
  }
  function notifyPending(uploaded = null) {
    try { pendingChannel?.postMessage({uploaded}); }
    catch (e) { log("pending notification"); }
  }
  function acceptUpload(lock, copy, elsewhere = true) {
    if (localCopies.get(lock) !== copy) return;
    localCopies.delete(lock);
    const session = copy.session.deref();
    if (!session) return;
    const name = copy.name;
    session.synced ??= new Set();
    session.synced.add(name);
    pendingRetries.get(lock)?.release();
    if (session.results.get(name + " / 端末") === "ダウンロード待ち")
      session.results.delete(name + " / 端末");
    reportSave(session, name, "R2", true);
    if (elsewhere) {
      noteSaved(session.name + "/" + name + "（別のタブでR2に保存済み）");
      $("recoveryStatus").textContent = name + " を別のタブで R2 に保存しました。";
    }
  }
  function connectPendingTabs() {
    if (!rescueAvailable || !state.storeEnabled || !state.storePrefix || !window.BroadcastChannel) return;
    try {
      pendingChannel = new window.BroadcastChannel("tab-coach-pending/" + state.storePrefix);
      pendingChannel.onmessage = ({data}) => {
        if (typeof data?.uploaded === "string") {
          for (const [lock, copy] of localCopies) {
            if (copy.id === data.uploaded) acceptUpload(lock, copy);
            else if (!copy.session.deref()) localCopies.delete(lock);
          }
        }
        void listPending();
      };
    } catch (e) { log("pending channel"); }
  }

  async function cleanUploaded(key, uploaded = null, expectedText) {
    const lock = rescueLock(key);
    const copy = localCopies.get(lock);
    const copyId = uploaded ?? copy?.id;
    if (uploaded && copy?.id === uploaded) acceptUpload(lock, copy, false);
    else if (!uploaded) localCopies.delete(lock);
    // 削除の失敗やページ終了に備え、送信済みの印を先に別のトランザクションで確定する。
    try {
      if (!await store.markSent(key,copyId,expectedText)) {
        notifyPending(uploaded);
        return false;
      }
    }
    catch (e) {
      log("pending receipt");
      rememberSent(key,copyId);
    }
    try {
      return await removePending(key,copyId,expectedText);
    } catch (e) {
      log("pending cleanup");
      $("cleanupNotice").textContent = "R2 に保存済みですが、端末の控えを削除できませんでした。「端末から削除」をお試しください。";
      return false;
    } finally { notifyPending(uploaded); }
  }
  async function finishPending(key, outcome) {
    if (outcome === "sent") {
      if (!await cleanUploaded(key)) return listPending();
    } else if (outcome) {
      // 自動保存の解除や中止を送信成功として記録しない。
      const copyId = localCopies.get(rescueLock(key))?.id;
      localCopies.delete(rescueLock(key));
      await removePending(key,copyId);
      notifyPending();
    } else notifyPending();
    if (!outcome || !$("rescueBox").hidden) await listPending();
  }

  function localJob(r) {
    return {
      render() {
        if (state.recording !== r) return;
        $("localCopyStatus").hidden = false;
        $("localCopyStatus").textContent = "PC用・" + this.staged;
      }
    };
  }
  function stageRecording(r, blob) {
    const pc = r.session.keepLocalRecording && !r.session.r2 && r.session.owner;
    const job = pc ? (r.pcJob ??= localJob(r)) : r.transfer;
    if (!job || (!pc && !r.session.keepPending)) return;
    if (!r.journal) {
      const key = rescueKey(r.session, r.file);
      const state = r.journal = { count:0, bytes:0, queued:0, failed:false };
      let start, finish;
      state.tail = new Promise(resolve => { start = resolve; });
      const outcome = new Promise(resolve => { finish = resolve; });
      const saving = navigator.locks.request(rescueLock(key), async () => {
        start();
        const result = await outcome;
        await state.tail;
        if (pc) {
          // 同じ録画のロックを保持したまま、フォルダ確定後だけ断片を削除する。
          if (result === "sent") await removePending(key,state.copyId);
          await listPending();
        } else await finishPending(key, result);
      }).catch(e => {
        state.failed = true;
        start();
        rescueError(e);
      });
      job.settle = success => {
        finish(success ? "sent" : job.cancelled);
        return saving;
      };
      state.fail = e => {
        state.failed = true;
        job.staged = "一時保存が途中で停止";
        rescueError(e);
        job.render();
      };
      state.close = () => {
        state.tail = state.tail.then(async () => {
          if (state.failed || state.bytes !== r.bytes || !state.count) return;
          const copyId = crypto.randomUUID();
          await store.put({
            format:"chunks", copyId, checksummed:true, unverified:state.unverified,
            count:state.count, bytes:state.bytes, type:r.mimeType, updatedAt:Date.now(),
          }, key);
          if (pc) state.copyId = copyId;
          else rememberCopy(r.session, r.file, copyId);
          job.staged = "端末に一時保存済み" + (state.unverified ? "（照合不可）" : "");
          job.render();
        }).catch(state.fail);
      };
    }
    const state = r.journal;
    if (state.failed) return;
    // 低速なディスクのために録画全体をメモリで待たせない。
    if (state.queued && state.queued + blob.size > 16 * 1024 * 1024) {
      state.fail(new Error("端末への書き込みが追いつきません。"));
      return;
    }
    state.queued += blob.size;
    state.tail = state.tail.then(async () => {
      if (state.failed) return;
      const part = state.count + 1;
      // 照合値の計算に失敗しても、録画本体と後続の断片は保存する。
      let sha256;
      try { sha256 = await recordingHashes(blob); }
      catch {
        try { sha256 = await recordingHashes(blob); }
        catch (e) {
          log("recording checksum");
          state.unverified ??= part;
          sha256 = null;
        }
      }
      await store.put({part, blob, checksummed:true, sha256, unverified:state.unverified, bytes:state.bytes + blob.size, updatedAt:Date.now()}, [...rescueKey(r.session, r.file), part]);
      state.count = part;
      state.bytes += blob.size;
      if (!state.failed) job.staged = "端末に途中保存 " + (state.bytes / 1048576).toFixed(1) + " MiB" +
        (state.unverified ? "（照合不可）" : "");
      job.render();
    }).catch(state.fail).finally(() => { state.queued -= blob.size; });
  }
  async function pendingChanged() {
    await listPending();
    throw new Error("ファイルの状態が変わりました。一覧を確認してもう一度操作してください。");
  }
  async function readRecording(item, meta, action, batch, legacyParts, legacyBlob) {
    const parts = legacyParts ?? await store.recordingParts(item.key);
    const blob = legacyBlob ?? joinRecording(item.key, meta, parts);
    let warning;
    if (item.partial || meta?.unverified || meta?.checksummed || parts.some(hasRecordingChecksum)) {
      try {
        const {changed,missing,reason} = await withFileCheck(item,action,batch,check=>
          checkRecordingContents(item,meta,parts,blob.size,check));
        if (changed) return pendingChanged();
        if (missing) warning = "保存時にチェックサムを記録できなかったため照合できません（断片 " + missing + "）。";
        if (reason) warning = reason + "。破損の可能性があります。";
      } catch (e) {
        if (!(e instanceof ChecksumUnavailable)) throw e;
        warning = e.message;
      }
    }
    if (warning && (action !== "download" || !window.confirm(warning + "端末に残る内容をそのままダウンロードしますか？")))
      throw new Error(warning + "端末の控えは残っています。");
    return blob;
  }
  // 下書きはファイルのキーに 0 を付けて区別する。確定版の保存まで同じロックを保つ。
  function textJournal(session, name) {
    session.textJournals ??= new Map();
    if (session.textJournals.has(name)) return session.textJournals.get(name);
    const key = rescueKey(session, name);
    let start, settle;
    const journal = { tail:new Promise(resolve => { start = resolve; }) };
    const outcome = new Promise(resolve => { settle = resolve; });
    const saving = navigator.locks.request(rescueLock(key), async () => {
      start(true);
      const result = await outcome;
      await journal.tail;
      await finishPending(key, result);
    }).catch(e => { start(false); rescueError(e); });
    journal.write = (data, job) => {
      // 書き込みが遅れている間の下書きは最新の一件だけを残す。
      if (!job) {
        journal.latest = data;
        if (journal.queued) return;
        journal.queued = true;
        data = null;
      }
      journal.tail = journal.tail.then(async locked => {
        if (!locked) return false;
        try {
          if (job) {
            const copyId = crypto.randomUUID();
            const saved = await pendingText(data);
            await store.finalizeText({...saved, copyId}, key);
            rememberCopy(session, name, copyId);
            job.staged = "端末に一時保存済み" + (saved.unverified ? "（照合不可）" : "");
            job.render();
          } else {
            journal.queued = false;
            const snapshot = journal.latest;
            journal.latest = null;
            await store.put(await pendingText(snapshot), [...key, 0]);
            if (session === state.currentSession && !session.ended && session.textJournals.get(name) === journal) {
              session.draftNames.add(name);
              showDrafts(session);
            }
          }
        } catch (e) {
          if (job) job.staged = "一時保存失敗";
          else {
            session.draftNames.delete(name);
            showDrafts(session);
          }
          rescueError(e);
        }
        return true;
      });
    };
    journal.close = discard => {
      session.textJournals.delete(name);
      session.draftNames.delete(name);
      showDrafts(session);
      settle(discard);
      return saving;
    };
    session.textJournals.set(name, journal);
    return journal;
  }
  function showDrafts(session) {
    if (session !== state.currentSession) return;
    $("draftStatus").textContent = session.ended || !session.draftNames.size ? "" :
      "端末に下書き保存済み　" + [...session.draftNames].map(n => n === "transcript.md" ? "文字起こし" : n).join(" ・ ");
  }
  function saveDrafts(session) {
    if (!session?.keepPending || !session.r2 || session !== state.currentSession || session.ended) return;
    clearTimeout(session.draftTimer);
    session.draftTimer = null;
    session.lastDraft = Date.now();
    if (session.autoText && session.spoken && session.draftVersion !== session.version) {
      session.draftVersion = session.version;
      textJournal(session, "transcript.md").write(transcriptMarkdown());
    }
    const rec = state.recording;
    if (rec?.session === session && rec.bytes && rec.draftVersion !== session.spoken) {
      rec.draftVersion = session.spoken;
      const text = buildVtt(rec);
      if (text.includes(" --> ")) textJournal(session, rec.base + ".vtt").write(text);
    }
  }
  function scheduleDrafts(session) {
    if (!session.keepPending || !session.r2 || session.ended || session.draftTimer) return;
    const wait = 1000 - (Date.now() - (session.lastDraft || 0));
    if (wait <= 0) saveDrafts(session);
    else session.draftTimer = setTimeout(() => saveDrafts(session), wait);
  }
  function stagePending(job, data) {
    if (!job?.session.keepPending) return;
    const journal = textJournal(job.session, job.name);
    job.staged = "一時保存中";
    journal.write(data, job);
    job.settle = success => journal.close(success ? "sent" : job.cancelled);
  }
  // 送信成功後も Web Lock を保持したまま、識別子のない録画を最新の断片から照合する。
  // この段階の読み取り失敗を送信失敗として扱うと、同じ内容を再送してしまう。
  async function matchesUploadedRecording(item, blob) {
    const controller = new AbortController();
    const label = "送信後の照合 ・ " + item.identity + " ・ " + item.key[2];
    try {
      const [saved] = await store.checkBatch([item],controller.signal);
      if (saved.reason || saved.broken || !(saved.legacy instanceof Blob)) return false;
      return await sameLegacy(blob,saved.legacy,{controller,report:checkProgress(rescueStatus,label)});
    } catch {
      log("pending verification after upload");
      return false;
    }
  }
  async function restorePending(item, action, batch) {
    const {key, partial:wasPartial, updatedAt:listedAt} = item;
    const [prefix, folder, file] = key;
    batch?.controller.signal.throwIfAborted();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15000);
    const cancel = () => ctl.abort();
    batch?.controller.signal.addEventListener("abort",cancel,{once:true});
    try {
      const res = await appFetch("/api/config", { cache:"no-store", signal:ctl.signal });
      const cfg = res.ok && await res.json();
      const pc = prefix.startsWith("pc:");
      if (pc && !["preview","download","delete"].includes(action)) throw new Error("PC 用の録画は送信できません。");
      if (!cfg || (pc ? !state.owner || cfg.userId !== state.owner || prefix !== "pc:"+state.owner : cfg.storePrefix !== prefix))
        throw new Error("元の利用者でログインしてから、もう一度お試しください。");
    } finally {
      clearTimeout(timer);
      batch?.controller.signal.removeEventListener("abort",cancel);
    }
    batch?.controller.signal.throwIfAborted();
    let data = await store.get(key);
    const partial = data === undefined;
    const isText = /\.(vtt|md)$/.test(file);
    const draft = partial && isText;
    if (!partial && !isText && action !== "delete") {
      const error = recordingFormatError(data);
      if (error) throw new Error(error + "。端末の控えは残っています。");
    }
    if (draft) data = await store.get([...key, 0]);
    const last = partial && !draft ? await store.lastPart(key) : null;
    if (partial && (draft ? data === undefined : !last)) {
      await listPending();
      throw new Error("このファイルは処理済みです。");
    }
    const updatedAt = last ? last.value?.updatedAt : data?.updatedAt;
    let legacy, legacyParts;
    if (!partial && !data?.copyId) {
      legacy = data?.format === "text" ? data.text : data;
      if (data?.format === "chunks") {
        legacyParts = await store.recordingParts(key);
        try { legacy = joinRecording(key, data, legacyParts); }
        catch (e) {
          if (action !== "delete" || item.legacy !== null) throw e;
          legacy = null;
        }
      }
    }
    if (partial !== wasPartial || item.copyId !== data?.copyId || listedAt !== updatedAt ||
        (draft && !samePartialState(item.partialState,partialSnapshot(data,0))) ||
        (!partial && !data?.copyId && !await checkLegacyAction(item,legacy,action,batch)) ||
        (action === "send" && !partial && item.bytes !== pendingBytes(data))) {
      return pendingChanged();
    }
    // 欠損した動画も削除できるよう、削除時は組み立てずに比較する。
    if (partial && !draft && action === "delete") {
      const same = await withFileCheck(item,action,batch,async check=>{
        const now = await store.partialParts(key);
        return samePartialRecording(item.partialState,now,check);
      });
      if (!same) return pendingChanged();
    }
    if (action === "send" && await alreadySent(key,item.copyId)) {
      await listPending();
      throw new Error("R2送信済みのため再送信を止めました。端末の控えを確認してください。");
    }
    if (partial && action === "send") throw new Error("下書きと未完了の動画は再送信できません。");
    if (action !== "delete" && isText) {
      await checkTextAction(data,action);
      batch?.controller.signal.throwIfAborted();
    }
    // メモリから再送する場合も、成功後に削除する端末の録画を先に照合する。
    const recording = action !== "delete" && !draft && (partial || data?.format === "chunks")
      ? await readRecording(item,data,action,batch,legacyParts,legacy) : undefined;
    batch?.controller.signal.throwIfAborted();
    // 保存先と版を確認し、同じタブのメモリ上の控えも一緒に解消する。
    const retry = pendingRetries.get(rescueLock(key));
    if (action === "send" && retry && !retry.local) {
      const copy = localCopies.get(rescueLock(key));
      if (copy && data?.copyId !== copy.id) throw new Error("別の版が保存されています。端末の控えを確認してください。");
      batch?.startUpload(item);
      await retry.sendLocked();
      if (!view.batchActive) rescueStatus.textContent = file + " をR2に保存しました。";
      return;
    }
    const copyId = data?.copyId;
    if (data?.format === "text") data = data.text;
    if (recording) data = recording;
    if (action === "preview") {
      const subtitles = typeof data === "string" ? null : await localSubtitles(key);
      return previewPending(item, data, subtitles);
    }
    if (action === "download") {
      const blob = typeof data === "string" ? new Blob([data], {type:"text/plain;charset=utf-8"}) : data;
      download(blob, folder + (draft ? "-draft-" : partial ? "-partial-" : "-") + file);
      rescueStatus.textContent = "ダウンロードの完了を確認後、不要な一時保存を削除してください。";
      return;
    }
    if (action === "send") {
      batch?.startUpload(item);
      const session = { name:folder, storePrefix:prefix, results:new Map() };
      if (!view.batchActive) rescueStatus.textContent = file + " を再送信しています…";
      if (typeof data === "string") {
        await resendText(session,file,data);
      } else {
        await uploadRecording(session, file, data);
      }
    }
    const expectedText = typeof legacy === "string" ? legacy : undefined;
    let cleaned = true;
    if (action === "send") {
      const same = !(legacy instanceof Blob) || await matchesUploadedRecording(item,data);
      cleaned = same && await cleanUploaded(key,copyId,expectedText);
    }
    else if (action === "delete") {
      if (!await removePending(key,copyId,expectedText,item.partialState)) {
        await listPending();
        throw new Error("別の版に変わったため削除しませんでした。一覧を確認してください。");
      }
      notifyPending();
    }
    else throw new Error("操作を確認してください。");
    if (!view.batchActive) rescueStatus.textContent = file + (action === "send" ? " をR2に保存しました。" : " の一時保存を削除しました。");
    if (!view.batchActive && !cleaned) rescueStatus.textContent += pendingCleanupMessage(1);
    await listPending();
    return cleaned;
  }

  const view = createPendingView(browser, {
    $, state, store, integrity, folderStamp, rescueStatus, rescueError, reasonFor,
    trackSave, restorePending
  });
  const {
    listPending, pendingSize, pendingCleanupMessage, checkProgress,
    checkLegacyAction, checkTextAction, withFileCheck
  } = view;
  const { localSubtitles, previewPending } = createPendingPreview(browser, {
    $, log, pendingSize, rescueLock, rescueStatus, store, textProblem, vttTime
  });

  return {
    noteSaved, offerLocal, offerDownload, rescueChoice, rescueAvailable, rescueKey, connectPendingTabs,
    listPending, cleanUploaded, stagePending, stageRecording, saveDrafts, scheduleDrafts, showDrafts
  };
}
