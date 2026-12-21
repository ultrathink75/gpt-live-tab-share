import { createRecordingMonitor } from "./media-health.mjs";
import { PART, createMultipart } from "./multipart.mjs";
import { abortWriter, bounded, openWriter, rememberLocal } from "./local-io.mjs";

export function createRecording(browser, {
  $, ui, S, val, miniPause, miniRec, miniTime, state, approvedSurfaces, sessionAudio,
  transcript, pendingFiles, network, diagnostics, log, pad2, duration, showWarn,
  saveSettings, showSaveHint, getSessionDir, clearPending, download, downloadText,
  retryText, saveTextFile, reportSave, totals, unsaved, updateSaveState
}) {
  const { window, Date, MediaStream, MediaRecorder, Blob } = browser;
  const { addNote, buildVtt, resetSpeakers } = transcript;
  const { noteSaved, offerDownload, rescueKey, scheduleDrafts, stageRecording } = pendingFiles;
  const { transfer, reasonFor, storeFetch, whenOnline } = network;
  const { failR2, finishR2, openR2, pumpR2, uploadRecording } = createMultipart(browser, {
    diagnostics, log, reasonFor, recordingWarning, stopIfNowhere, manualSend:network.manualSend, storeFetch, updateSaveState, whenOnline
  });

  const recordingApproved = new WeakSet();
  // ===== 録画 =====
  // 共有中のトラック（このページが裏のタブでも止まらない）と、あなたの声とコーチの声を混ぜた音を MediaRecorder で録る。
  // 1 秒ごとに出てくるかけらを、フォルダにはそのまま書き足し、R2 には 8 MiB ずつのマルチパートで送る。分割時は時間と容量を確認する。
  // 書き込みが確定するまで Blob 参照を保持し、失敗時はダウンロードで渡す。
  const MEM_MAX = 400 * 1024 * 1024;
  const monitorRecording = createRecordingMonitor(browser,$,MEM_MAX);
  const COMPACT_SEGMENT = 96 * 1024 * 1024;
  // 保持量が上限に達したか。フォルダに残せている録画があれば、先にその R2 への送信をあきらめて空ける
  // （R2 の遅れで、正常なフォルダへの録画まで止めない）
  function overLimit() {
    if (totals().bytes < MEM_MAX) return false;
    // 保存先の確定前に最後の控えを捨てない。
    for (const x of unsaved) {
      if (x.backup && x.localDone) x.backup = null;
    }
    if (totals().bytes < MEM_MAX) return false;
    const spare = [...unsaved]
      .filter((x) => x.r2?.bufBytes && !x.r2.failed && x.localDone)
      .sort((a, b) => b.r2.bufBytes - a.r2.bufBytes);
    for (const r of spare) {
      diagnostics.fail("video",{code:"pressure"});
      failR2(r, "R2 への送信が追いつかないため、この録画の R2 への保存をやめました（送れたところまでを残します）。フォルダへの保存は続けます。");
      if (totals().bytes < MEM_MAX) break;
    }
    updateSaveState();
    return totals().bytes >= MEM_MAX;
  }
  // 希望する動作と実際に書き込み中の録画（rec）を分ける。
  let recordingIntent = "off"; // off / on（共有待ちを含む） / paused
  let rec = null, recSeq = 0;
  function pickMime() {
    const list = ["video/mp4;codecs=avc1,opus", "video/mp4;codecs=avc1,mp4a", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"];
    return list.find((m) => window.MediaRecorder?.isTypeSupported?.(m)) ?? "";
  }
  function showRecordingTime() {
    monitorRecording(rec?.mr ? rec : null,rec?.mr ? totals().bytes : 0);
    const elapsed = (state.currentSession?.recorded || 0) + (rec?.mr ? Math.max(0, Date.now() - rec.startedAt) : 0);
    const status = recordingIntent === "paused" ? "一時停止" : rec?.mr ? "● 録画中" : rec ? "準備中" : recordingIntent !== "off" ? "共有待ち" : "録画停止";
    $("recordTime").textContent = status + " " + duration(elapsed);
    $("recordTime").classList.toggle("recording", !!rec?.mr);
    miniTime.textContent = $("recordTime").textContent + " ・ " + $("liveCost").textContent;
  }
  function setRecUi() {
    const enabled = state.ready && !state.userEnding;
    if (!rec?.pcJob) $("localCopyStatus").hidden = true;
    const preparing = !!rec && !rec.mr;
    const label = recordingIntent === "paused" ? "録画を終了" : preparing ? "準備を中止" : rec ? "録画を止める" : recordingIntent !== "off" ? "録画予約を解除" : "録画";
    for (const button of [ui.rec, miniRec]) {
      button.disabled = !enabled;
      button.classList.toggle("on", recordingIntent !== "off");
      button.setAttribute("aria-pressed",String(recordingIntent !== "off"));
      button.textContent = label;
    }
    for (const button of [$("pauseRec"), miniPause]) {
      button.hidden = recordingIntent !== "paused" && !rec?.mr;
      button.disabled = !enabled || !state.videoTrack;
      button.textContent = recordingIntent === "paused" ? "録画を再開" : "一時停止";
    }
    // 「共有中は自動で録画」は、人が変えたときだけ動かす（requestRecording）。エラーで止まったときに切ると、次の会話が録画されない
    ui.recBadge.classList.toggle("hidden", !rec?.mr);
    if (rec?.mr) ui.recBadge.textContent = `● 録画中 ${(rec.bytes / 1048576).toFixed(1)} MiB`;
    showRecordingTime();
  }
  function recordingWarning(r, message) {
    if (r.session === state.currentSession) showWarn(message);
    else noteSaved(`${r.session.name}/${r.file} ${message}`);
  }
  async function startRecording() {
    if (rec || !state.videoTrack || recordingIntent !== "on" || !state.ready || state.userEnding) return;
    if (approvedSurfaces.get(state.videoTrack) === "monitor" && !recordingApproved.has(state.videoTrack)) {
      if (!window.confirm("画面全体と会話の音声を録画しますか？ 通知や他のアプリも保存されます。キャンセルすると共有だけを続け、この会話の自動録画を止めます。")) {
        recordingIntent = "off";
        setRecUi();
        return;
      }
      recordingApproved.add(state.videoTrack);
    }
    if (overLimit()) {
      recordingIntent = "off"; setRecUi(); showWarn("録画の保持量が上限です。保存完了を待つか、録画をダウンロードしてください。"); return;
    }
    if (!window.MediaRecorder || !state.audioCtx) { ui.videoStatus.textContent = "このブラウザは録画に対応していません。"; recordingIntent = "off"; setRecUi(); return; }
    const mime = pickMime();
    const ext = mime.includes("mp4") ? "mp4" : "webm";
    const n = ++recSeq;
    // フォルダ（localTail）と R2（r2Tail）は別々に進める。片方が遅れたり固まったりしても、もう片方を待たせない
    const r = {
      n, session: state.currentSession, base: `recording-${pad2(n)}`, ext, records: transcript.records, startedAt: Date.now(), endedAt: 0, bytes: 0, mr: null,
      dir: null, local: null, localFailed: false, localTail: Promise.resolve(),
      r2: null, r2Tail: Promise.resolve(), mem: null, backup: [],
    };
    r.file = `${r.base}.${ext}`;
    rec = r;   // 二重に始めないよう、先に置く
    unsaved.add(r); setRecUi(); updateSaveState();
    try {
      r.preparing = new AbortController();
      ({dir:r.dir, writer:r.local, handle:r.handle} = await openWriter(browser.setTimeout, getSessionDir, r.session, r.file, r.preparing.signal));
    } catch (e) { diagnostics.fail("local",e,r.session,r.file); log("rec local"); if (rec === r) showWarn("フォルダに録画できません：" + e.message + (r.session.r2 ? " R2 に録画します。" : " 録画後にダウンロードしてください。")); }
    if (rec !== r || !state.videoTrack) { await finishSegment(r); return; }   // 準備のあいだに止められた
    if (r.session.r2) {
      r.r2 = { uploadId: null, buf: [], bufBytes: 0, part: 0, parts: [], failed: false };
      r.transfer = transfer(r.session, r.file, r);
      r.r2Tail = openR2(r);   // 返事を待たずに録画を始める
    }
    if (!r.local && !r.r2) { r.mem = { chunks: [], bytes: 0 }; r.backup = null; }
    try {
      const stream = new MediaStream([state.videoTrack, ...sessionAudio.recordingTracks(state.audioCtx)]);
      r.mr = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 2_500_000 } : undefined);
      r.mr.ondataavailable = (e) => { if (e.data.size) handleChunk(r, e.data); };
      r.mr.onerror = (e) => log("rec error");   // このあと onstop が来る
      r.mr.onstop = () => {
        const unexpected = rec === r;   // こちらから止めていないのに、ブラウザが録画を止めた
        if (unexpected) endSegment();
        void finishSegment(r);
        if (!unexpected || recordingIntent === "off") return;
        // しばらく録れていたなら次のファイルで続ける。すぐ止まるなら、繰り返さずに知らせる
        if (r.endedAt - r.startedAt > 5000 && state.videoTrack?.readyState === "live") void startRecording();
        else { recordingIntent = "off"; setRecUi(); showWarn("録画が止まりました。「録画」を押すと、もう一度始められます。"); }
      };
      r.startedAt = Date.now();
      r.mr.start(1000);
      resetSpeakers();
    } catch (e) {
      ui.videoStatus.textContent = "録画を始められませんでした：" + e.message;
      if (rec === r) rec = null;
      recordingIntent = "off"; setRecUi();
      await finishSegment(r);
      return;
    }
    addNote(`— 録画を始めました（${r.file}） —`);
    setRecUi();
  }
  function stopRecorder(r) {
    r.preparing?.abort();
    if (!r.endedAt && r.mr && r.records === transcript.records) addNote(`— 録画を区切りました（${r.file}） —`);
    if (!r.endedAt && r.mr) r.session.recorded += Math.max(0, Date.now() - r.startedAt);
    r.endedAt ||= Date.now();
    if (r.mr && r.mr.state !== "inactive") r.mr.stop();   // 準備中（mr がない）なら、startRecording が後片付けする
  }
  // 録画の区切り（共有を止めた・切り替えた・録画を止めた）
  let splittingRecorder = null;
  function endSegment() {
    // 次のファイルの準備中でも、前の録画に音声が残り続けないよう直ちに止める。
    if (splittingRecorder) {
      stopRecorder(splittingRecorder);
      splittingRecorder = null;
    }
    const r = rec;
    if (!r) return;
    rec = null;
    stopRecorder(r);
    setRecUi();
  }
  // 長い録画は、ときどき次のファイルに移る。仕上げたファイルは、あとでブラウザが落ちても残る。
  // 途切れないよう、次の録画を始めてから前の録画を止める（つなぎ目は少し重なる）
  async function splitRecording() {
    const old = rec;
    rec = null;
    splittingRecorder = old;
    try { await startRecording(); }
    finally {
      if (splittingRecorder === old) {
        stopRecorder(old);
        splittingRecorder = null;
      }
    }
  }
  function handleChunk(r, blob) {
    r.bytes += blob.size;
    stageRecording(r, blob);
    if (r.bytes === blob.size && r.session.spoken) scheduleDrafts(r.session);
    r.backup?.push(blob);
    if (r.local && !r.localFailed) {
      r.localBytes = (r.localBytes || 0) + blob.size;
      r.localTail = r.localTail.then(() => writeLocal(r, blob)).finally(() => {
        r.localBytes -= blob.size;
        updateSaveState();
      });
    }
    if (r.r2 && !r.r2.failed) {
      r.r2.buf.push(blob); r.r2.bufBytes += blob.size;
      // 通信待ちが続いても、断片ごとの未実行の Promise を積み上げない。
      if (!r.r2.pumping && r.r2.bufBytes >= PART) {
        r.r2.pumping = true;
        r.r2Tail = r.r2Tail.then(() => pumpR2(r));
      }
    }
    if (r.mem) {
      r.mem.chunks.push(blob); r.mem.bytes += blob.size;
    }
    updateSaveState();
    if (rec && overLimit()) {
      diagnostics.fail("video",{code:"pressure"});
      recordingIntent = "off"; endSegment();
      showWarn("録画の保持量が400 MiBに達したため録画を停止しました。保存待ちの記録を確認してください。", 20000);
    }
    if (rec !== r) return;
    ui.recBadge.textContent = `● 録画中 ${(r.bytes / 1048576).toFixed(1)} MiB`;
    // メモリにためているときは、区切ってもブラウザが落ちれば消えるので、区切らない（全体で 400 MB までに収める）
    // R2 が滞っている間は小分けの送信を増やさず、従来の分割条件を維持する。
    const compact = r.backup && r.session.compactRecording && r.bytes >= COMPACT_SEGMENT &&
      (!r.r2 || r.r2.failed || r.r2.bufBytes <= 2 * PART);
    // 時間分割を無効にしても、未確定の単一ファイルが上限に届く前に区切る。
    if (!r.mem && (r.bytes >= MEM_MAX / 2 ||
      (r.session.split > 0 && (compact || Date.now() - r.startedAt >= r.session.split)))) void splitRecording();
  }
  // どこにも残せない録画を続けない
  function stopIfNowhere(r) {
    if (rec !== r || r.mem || (r.local && !r.localFailed) || (r.r2 && !r.r2.failed)) return;
    recordingIntent = "off";
    endSegment();
    showWarn("録画を保存できなくなったので、録画を止めました。空き容量や通信を確かめて「録画」を押してください。", 20000);
  }
  async function writeLocal(r, blob) {
    if (r.localFailed) return;
    try { await bounded(browser.setTimeout, r.local.write(blob)); }
    catch (e) {
      r.localFailed = true;
      abortWriter(r.local);
      diagnostics.fail("local",e,r.session,r.file);
      log("rec local write");
      if (r.r2 && !r.r2.failed) recordingWarning(r, "フォルダに録画を書けなくなりました。R2 への保存は続けます。");
      stopIfNowhere(r);
    }
  }
  async function resendRecording(r, blob) {
    const { session, file } = r;
    await uploadRecording(session, file, blob);
    await clearPending(session, file);
    unsaved.delete(r);
    session.results.delete(file + " / 端末");
    reportSave(session, file, "R2", true);
  }
  function offerRecording(r) {
    if (r.received || r.offered || !r.bytes || !(r.mem || r.backup)) return false;
    const blob = new Blob(r.mem?.chunks ?? r.backup, { type: r.mimeType || r.mr?.mimeType || (r.ext === "mp4" ? "video/mp4" : "video/webm") });
    r.offered = true;
    r.mem = { bytes: r.bytes };
    offerDownload(`${r.session.name}/${r.file}（${(blob.size / 1048576).toFixed(1)}MB・端末内のみ）`, () => {
      download(blob, `${r.session.name}-${r.file}`);
      unsaved.delete(r);
      r.session.results.set(r.file + " / 端末", "ダウンロード開始");
    }, r.session.r2 && blob.size === r.bytes ? () => resendRecording(r, blob) : null,
      r.session.keepPending && rescueKey(r.session, r.file), () => unsaved.delete(r));
    r.session.results.set(r.file + " / 端末", "ダウンロード待ち");
    return true;
  }
  async function finalizeUpload(r) {
    let result;
    try {
      await r.r2Tail;
      result = r.transfer.cancelled ? null : await finishR2(r);
      if (result === "R2") {
        diagnostics.ok("mpu-complete",r.session,r.file);
        r.remoteDone = true;
        releaseRecordingBackup(r);
      }
      return result;
    } finally {
      // 中止したアップロードの片付けはダウンロード・保存結果の表示を待たせない。
      if (r.transfer.cancelled && !result && r.r2.uploadId) {
        const extra = "&uploadId=" + encodeURIComponent(r.r2.uploadId);
        void storeFetch(r.session,"mpu-abort",r.file,{method:"POST"},extra,10000)
          .catch(() => log("cancelled upload cleanup failed"));
      }
      if (r.transfer.settle) await r.transfer.settle(result === "R2");
      r.transfer.finish();
      r.transferDone = true;
      r.r2.buf = [];
      r.r2.bufBytes = 0;
      r.r2.parts = [];
      releaseRecordingBackup(r);
    }
  }
  // 動画が確定したら字幕などの完了を待たずに解放する。
  // PC だけが確定し R2 の再試行中なら「今すぐダウンロード」用の控えを維持する。
  function releaseRecordingBackup(r) {
    if (r.remoteDone || (r.localDone && (!r.transfer || r.transferDone)) || r.transfer?.cancelled) {
      r.backup = null;
      r.transfer?.render();
      updateSaveState();
    }
  }
  async function finishSegment(r) {
    r.endedAt ||= Date.now();
    r.closed = true;
    // 最終チャンクを受け取った後は、保存に必要な形式だけを残す。
    if (r.mr) {
      r.mimeType = r.mr.mimeType || "video/" + r.ext;
      r.mr.ondataavailable = r.mr.onerror = r.mr.onstop = null;
      r.mr = null;
    }
    r.journal?.close();
    r.transfer?.render();
    try {
      const vtt = r.bytes ? buildVtt(r) : "";
      r.records = null;
      // フォルダ・R2・字幕を別々に仕上げる。R2 が遅れていても、フォルダの分は先に残る
      const results = await Promise.all([
        r.localTail.then(() => r.local && finishLocal(r)).then(result => {
          r.pcJob?.settle?.(!!result);
          if (r.bytes && r.session.root) reportSave(r.session, r.file, "フォルダ", r.uncertain ? null : !!result);
          return result;
        }),
        r.r2 && finalizeUpload(r).then(result => {
          if (r.bytes && !r.transfer.cancelled) reportSave(r.session, r.file, "R2", result === "R2" || !!r.session.synced?.has(r.file));
          return result;
        }),
        r.bytes ? saveTextFile(`${r.base}.vtt`, vtt, { session: r.session, patient: true }) : [],
      ]);
      const vttWhere = results.pop();
      const where = results.filter(Boolean);
      if (r.session.synced?.has(r.file)) where.push("R2");
      if (r.session.synced?.has(r.base + ".vtt")) vttWhere.push("R2");
      if (!vttWhere.length && vtt.includes(" --> ")) {
        r.session.results.set(r.base + ".vtt / 端末", "ダウンロード待ち");
        const pendingVtt = {};
        unsaved.add(pendingVtt);
        offerDownload(`${r.base}.vtt（字幕）`, () => {
          downloadText(r.session, r.base + ".vtt", vtt);
          unsaved.delete(pendingVtt);
          r.session.results.set(r.base + ".vtt / 端末", "ダウンロード開始");
        }, retryText(r.session, r.base + ".vtt", vtt, () => unsaved.delete(pendingVtt)),
          r.session.keepPending && rescueKey(r.session, r.base + ".vtt"), () => unsaved.delete(pendingVtt));
      }
      if (r.transfer?.cancelled) {
        r.session.results.set(r.file + " / R2", "送信中止");
        where.push("R2送信中止");
      }
      if (r.localDone && r.r2 && !r.transfer.cancelled && !where.includes("R2")) {
        pendingFiles.offerLocal(r.session,r.file,blob=>resendRecording(r,blob));
      }
      if (r.received) where.push("ダウンロード開始");
      if (!r.received && !where.includes("フォルダ") && !where.includes("R2")) {
        if (r.bytes && (r.session.r2 || r.session.root)) where.push(r.uncertain ? "フォルダ保存結果未確認" : "保存できませんでした");
        if (offerRecording(r)) where.push("ダウンロード待ち");
      }
      if (r.bytes) {
        noteSaved(`${r.file}（${(r.bytes / 1048576).toFixed(1)}MB・${where.join("・") || "保存できませんでした"}）${vttWhere.length ? `、字幕 ${r.base}.vtt` : ""}`);
      }
    } catch (e) {
      log("rec finish");
      if (!r.localDone && !r.remoteDone) offerRecording(r);
      reportSave(r.session, r.file, "録画", false);
      recordingWarning(r, "録画の保存処理に失敗しました。保存先を確認してください。");
    }
    finally { if (r.received) r.mem = null; r.backup = null; r.finished = true; if (!r.mem?.bytes) unsaved.delete(r); updateSaveState(); }
  }
  async function finishLocal(r) {
    let ok = false;
    if (r.localFailed) return null;
    try { await bounded(browser.setTimeout, r.local.close(), 30000, true); ok = r.localDone = r.bytes > 0 && !r.localFailed; }
    catch (e) { r.uncertain = e.uncertain; diagnostics.fail("local",e,r.session,r.file); log("rec close"); if (r.bytes) recordingWarning(r, e.uncertain ? e.message : "フォルダへの録画の保存を仕上げられませんでした。"); }
    // 何も録れなかったときは、空のファイルを残さない
    if (!r.bytes && !r.uncertain) { try { await bounded(browser.setTimeout, r.dir?.removeEntry(r.file)); } catch { /* 無視 */ } }
    if (ok) {
      rememberLocal(browser.setTimeout,r.session,r.file,r.handle,r.bytes);
      releaseRecordingBackup(r);
    }
    return ok ? "フォルダ" : null;
  }
  function requestRecording(wanted) {
    if (state.userEnding || (!state.ready && !state.reconnecting)) return;
    recordingIntent = wanted ? "on" : "off";
    S.autoRec.checked = wanted;
    saveSettings();
    showSaveHint();
    if (!wanted) endSegment();
    else if (state.videoTrack) void startRecording();
    setRecUi();
  }
  S.autoRec.addEventListener("change", () => requestRecording(val("autoRec")));
  ui.rec.onclick = miniRec.onclick = () => requestRecording(recordingIntent === "off");
  // 一時停止中を字幕にも含めないよう、再開時は新しい動画にする。
  $("pauseRec").onclick = miniPause.onclick = () => {
    if (!state.ready || state.userEnding || recordingIntent === "off" || !state.videoTrack) return;
    recordingIntent = recordingIntent === "paused" ? "on" : "paused";
    resetSpeakers();
    if (recordingIntent === "paused") {
      endSegment();
      showWarn("録画を一時停止しました。会話と画面の共有は続きます。再開すると新しい動画になります。");
    } else {
      if (ui.warn.textContent.startsWith("録画を一時停止")) ui.warn.classList.remove("show");
      void startRecording();
    }
    setRecUi();
  };

  return {
    endSegment, setRecUi, showRecordingTime, startRecording, uploadRecording,
    get current() { return rec; },
    beginSession(enabled) {
      recSeq = 0;
      recordingIntent = enabled ? "on" : "off";
    },
    cancelIntent() { recordingIntent = "off"; }
  };
}
