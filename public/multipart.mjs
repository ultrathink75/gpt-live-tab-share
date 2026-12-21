export const PART = 8 * 1024 * 1024;
const PART_TIMEOUT_MS = 120_000;

export function createMultipart(browser, {
  diagnostics, log, reasonFor, recordingWarning, stopIfNowhere, manualSend, storeFetch, updateSaveState, whenOnline
}) {
  const { Date, Blob, setTimeout } = browser;

  // 録画中は保持量の上限まで、おわったあとは GIVE_UP_MS まで、通信が戻るのを待つ
  const recordingOnline = (r, job, stop) => whenOnline(job, { since: () => r.endedAt || Date.now(), stop, transfer: r.transfer });
  async function openR2(r) {
    try {
      const created = await recordingOnline(r, () => storeFetch(r.session, "mpu-create", r.file, { method: "POST" }), () => r.r2.failed);
      r.r2.uploadId = created.uploadId;
      r.r2.recordingId = created.recordingId;
    } catch (e) {
      if (r.transfer.cancelled) return;
      log("rec r2");
      const { buf, bufBytes, failed } = r.r2;
      failR2(r, "R2 に録画を置けませんでした：" + e.message, { check: false });
      // ほかに保存先がなければ、ここまでの分もまとめてメモリに残し、ダウンロードで渡す
      if (!failed && !r.local) { r.mem = { chunks: buf, bytes: bufBytes }; r.backup = null; }
      else stopIfNowhere(r);
    }
  }
  function failR2(r, message, { check = true } = {}) {
    if (r.r2.failed) return;
    r.r2.failed = true;
    r.r2.buf = []; r.r2.bufBytes = 0;
    recordingWarning(r, message);
    if (check) stopIfNowhere(r);
  }
  async function pumpR2(r) {
    try {
      while (r.r2.bufBytes >= PART && !r.r2.failed && !r.transfer.cancelled) await uploadPart(r);
    } finally { r.r2.pumping = false; }
  }
  // 復旧後に待機列全体を何度も Blob にまとめず、先頭の最大 8 MiB だけを切り出す。
  function takePart(queue) {
    let remaining = Math.min(PART,queue.bufBytes);
    const chunks = [];
    let consumed = 0;
    while (remaining > 0) {
      const chunk = queue.buf[consumed];
      if (chunk.size <= remaining) {
        chunks.push(chunk);
        remaining -= chunk.size;
        consumed++;
      } else {
        chunks.push(chunk.slice(0,remaining));
        queue.buf[consumed] = chunk.slice(remaining);
        remaining = 0;
      }
    }
    queue.buf.splice(0,consumed);
    const body = chunks.length === 1 ? chunks[0] : new Blob(chunks);
    queue.bufBytes -= body.size;
    return body;
  }
  async function uploadPart(r) {
    const body = takePart(r.r2);
    if (!body.size) return;
    r.inFlight = body.size;
    updateSaveState();
    try { await sendPart(r, body); }
    finally { r.inFlight = 0; updateSaveState(); }
  }
  async function sendPart(r, body) {
    const part = ++r.r2.part;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const j = await recordingOnline(r, () => storeFetch(r.session, "mpu-part", r.file, { method: "PUT", body }, `&uploadId=${encodeURIComponent(r.r2.uploadId)}&part=${part}`, PART_TIMEOUT_MS), () => r.r2.failed);
        r.sent = (r.sent || 0) + body.size;
        r.r2.parts.push({ partNumber: j.partNumber, etag: j.etag });
        return;
      } catch (e) {
        log(`rec part ${part} failed (attempt ${attempt})`);
        if (r.r2.failed) return;
        if (r.transfer.cancelled) { r.r2.failed = true; return; }
        if (attempt < 3 && !e.network && !e.temporary && !e.status) await new Promise((ok) => setTimeout(ok, 1000 * attempt));
        else failR2(r, "R2 への録画の保存が途中で失敗しました。R2 には、送れたところまでを残します。");
      }
    }
  }
  // 手動再送は新しいアップロードを作り、全パートが揃うまで既存の録画を置き換えない。
  async function uploadRecording(session, file, blob) {
    return manualSend(session,file,blob.size,async step=>{
      const {uploadId,recordingId}=await step("mpu-create",{method:"POST"});
      const extra="&uploadId="+encodeURIComponent(uploadId);
      const parts=[];
      try {
        for (let offset=0;offset<blob.size;offset+=PART) {
          const body=blob.slice(offset,offset+PART);
          const {partNumber,etag}=await step("mpu-part",{method:"PUT",body},extra+"&part="+(parts.length+1),PART_TIMEOUT_MS);
          parts.push({partNumber,etag});
        }
        await completeUpload(session,file,extra,parts,blob.size,recordingId,step);
        diagnostics.ok("mpu-complete",session,file);
      } catch(e) {
        await storeFetch(session,"mpu-abort",file,{method:"POST"},extra,10000).catch(()=>{});
        throw e;
      }
    });
  }
  async function completeUpload(session, file, extra, parts, size, recordingId, send) {
    const init = {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ parts, size, recordingId }),
    };
    const result = send ? await send("mpu-complete",init,extra)
      : await storeFetch(session,"mpu-complete",file,init,extra);
    if (result.recordingId !== recordingId || result.size !== size) {
      diagnostics.fail("mpu-complete",{code:"invalid"},session,file);
      throw new Error("録画の識別子またはサイズが一致しません。");
    }
  }
  async function finishR2(r) {
    if (!r.r2.uploadId) return null;   // 始められなかった
    try {
      while (!r.r2.failed && !r.transfer.cancelled && r.r2.bufBytes) await uploadPart(r);
      if (r.transfer.cancelled) return null;
      const extra = `&uploadId=${encodeURIComponent(r.r2.uploadId)}`;
      if (!r.r2.parts.length) {
        await recordingOnline(r, () => storeFetch(r.session, "mpu-abort", r.file, { method: "POST" }, extra));
        return null;
      }
      // 途中で失敗したときも、送れたところまでで仕上げる（途中までの録画を捨てない）
      if (!r.r2.failed && r.sent !== r.bytes) throw new Error("録画サイズが一致しません。");
      await recordingOnline(r, () => completeUpload(r.session, r.file, extra, r.r2.parts, r.sent, r.r2.recordingId));
      return r.r2.failed ? "R2（途中まで）" : "R2";
    } catch (e) {
      log("rec r2 complete");
      if (!r.transfer.cancelled) recordingWarning(r, "R2 への録画の保存を仕上げられませんでした。" + reasonFor(e));
      return null;
    }
  }

  return { failR2, finishR2, openR2, pumpR2, uploadRecording };
}
