// 保存形式を共通化し、一覧・診断・再送で同じ内容を照合する。
// Blob の読み取りとチェックサムの計算は IndexedDB のトランザクション外で行う。
export function createPendingIntegrity({ Blob, Date }) {
  // 一覧では未完了録画の各断片のメタデータと不変の Blob 参照だけを保持する。
  function partialSnapshot(data, part) {
    return {part, number:data?.part, updatedAt:data?.updatedAt, bytes:pendingBytes(data),
      text:part === 0 ? (typeof data === "string" ? data : data?.text) : undefined,
      blob:data?.blob instanceof Blob ? data.blob : undefined,
      hashes:data?.sha256, checksummed:data?.checksummed, unverified:data?.unverified};
  }
  function samePartialState(before, now) {
    return before.part === now.part && before.number === now.number && before.updatedAt === now.updatedAt &&
      before.bytes === now.bytes && before.text === now.text &&
      before.blob?.size === now.blob?.size && before.blob?.type === now.blob?.type &&
      before.checksummed === now.checksummed && before.unverified === now.unverified &&
      (before.hashes === now.hashes || (Array.isArray(before.hashes) && Array.isArray(now.hashes) &&
        before.hashes.length === now.hashes.length && before.hashes.every((hash,i)=>hash === now.hashes[i])));
  }
  function samePartList(before, now) {
    return before.length === now.length && before.every((part,i)=>samePartialState(part,now[i]));
  }
  async function samePartialRecording(before, now, check) {
    if (!samePartList(before,now)) return false;
    const total = now.reduce((sum,part)=>sum+(part.blob?.size || 0),0);
    let offset = 0;
    const progress = {controller:check.controller,report:done=>check.report(offset+done,total)};
    for (const [i,part] of now.entries()) {
      if (!await sameLegacy(before[i].blob,part.blob,progress)) return false;
      offset += part.blob?.size || 0;
    }
    return true;
  }
  // 保存形式の一部。大きな録画断片でも一度に読み込むのは最大 1 MiB。
  const recordingBlockSize = 1024 * 1024;
  async function recordingHashes(blob, check, offset, total) {
    const hashes = [];
    for (let start = 0; start < blob.size; start += recordingBlockSize) {
      check?.controller.signal.throwIfAborted();
      const block = await blob.slice(start,start+recordingBlockSize).arrayBuffer();
      const hash = await sha256Hex(block);
      check?.controller.signal.throwIfAborted();
      hashes.push(hash);
      check?.report(offset + start + block.byteLength,total);
    }
    return hashes;
  }
  class ChecksumUnavailable extends Error {}
  async function verifyRecording(parts,total,check) {
    let offset = 0;
    for (const part of parts) {
      let hashes;
      try { hashes = await recordingHashes(part.blob,check,offset,total); }
      catch {
        check.controller.signal.throwIfAborted();
        throw new ChecksumUnavailable("録画のチェックサムを計算できませんでした。再試行してください。");
      }
      if (!Array.isArray(part.sha256) || hashes.length !== part.sha256.length ||
          hashes.some((hash,i) => hash !== part.sha256[i]))
        return "録画のチェックサムが一致しません（断片 " + part.part + "）";
      offset += part.blob.size;
    }
  }
  // 同一トランザクションでキーと値を取得し、断片内の番号だけでは検出できない欠落も確認する。
  function recordingKeyMatches(key, number) {
    return key.length === 4 && key[3] === number;
  }
  function hasRecordingChecksum(part) {
    return part.checksummed || part.sha256 !== undefined;
  }
  function recordingFormatError(data) {
    if (data instanceof Blob) return data.size ? undefined : "録画が空です";
    if (data?.format !== "chunks") return "録画の保存形式が不正です";
  }
  // 診断と復元で同じ断片を照合する。未完了録画は一覧取得時との比較を先に行う。
  async function checkRecordingContents(item, meta, parts, bytes, check) {
    const missing = meta?.unverified || parts.find(part=>part.sha256 === null)?.part;
    const checksummed = meta?.checksummed || parts.some(hasRecordingChecksum);
    let verification = check;
    if (item.partial) {
      const current = parts.map((part,i)=>partialSnapshot(part,i+1));
      const total = checksummed && !missing ? bytes*2 : bytes;
      const compare = {controller:check.controller,report:done=>check.report(done,total)};
      if (!await samePartialRecording(item.partialState,current,compare)) return {changed:true};
      verification = {controller:check.controller,report:done=>check.report(bytes+done,total)};
    }
    if (missing) return {missing};
    if (!checksummed) return {old:true};
    return {reason:await verifyRecording(parts,bytes,verification)};
  }
  function recordingPartError(item, number, bytes) {
    if (item?.part !== number || !(item.blob instanceof Blob))
      return "録画の一部が見つかりません（断片 " + number + "）";
    if (!item.blob.size) return "録画の断片が空です（断片 " + number + "）";
    if (item.bytes !== undefined && item.bytes !== bytes + item.blob.size)
      return "録画の累積容量が一致しません（断片 " + number + "）";
  }
  function recordingStructure(meta, parts) {
    if (!parts.length) return {error:"録画の一部が見つかりません。"};
    let bytes = 0;
    for (const [index,item] of parts.entries()) {
      const error = recordingPartError(item,index+1,bytes);
      if (error) return {error:error + "。"};
      bytes += item.blob.size;
    }
    if (meta && (parts.length !== meta.count || bytes !== meta.bytes))
      return {error:"録画の断片数またはサイズが一致しません。"};
    return {bytes};
  }
  function joinRecording(key, meta, parts) {
    const {error} = recordingStructure(meta,parts);
    if (error) throw new Error(error);
    const type = meta?.type || (key[2].endsWith(".mp4") ? "video/mp4" : "video/webm");
    return new Blob(parts.map(item => item.blob), {type});
  }

  function pendingBytes(data) {
    if (typeof data === "string") return new Blob([data]).size;
    if (data instanceof Blob) return data.size;
    if (Number.isSafeInteger(data?.bytes)) return data.bytes;
  }
  async function sameLegacy(a,b,check) {
    check?.controller.signal.throwIfAborted();
    if (a === b) return true;
    if (!(a instanceof Blob && b instanceof Blob) || a.size !== b.size || a.type !== b.type) return false;
    const step = 1024 * 1024;
    for (let offset = 0; offset < a.size; offset += step) {
      if (check?.skip?.()) return false;
      const left = new Uint8Array(await a.slice(offset,offset+step).arrayBuffer());
      check?.controller.signal.throwIfAborted();
      if (check?.skip?.()) return false;
      const right = new Uint8Array(await b.slice(offset,offset+step).arrayBuffer());
      check?.controller.signal.throwIfAborted();
      if (check?.skip?.()) return false;
      for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
      check?.report?.(Math.min(a.size,offset+step),a.size);
    }
    return true;
  }
  async function sha256Hex(bytes) {
    const digest = await crypto.subtle.digest("SHA-256",bytes);
    return Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,"0")).join("");
  }
  async function pendingText(text) {
    const content = new TextEncoder().encode(text);
    const data = {format:"text", text, bytes:content.byteLength, updatedAt:Date.now(), checksummed:true};
    try { data.sha256 = await sha256Hex(content); }
    catch {
      try { data.sha256 = await sha256Hex(content); }
      catch { data.unverified = "text"; }
    }
    return data;
  }
  async function textProblem(data) {
    if (typeof data === "string") return;
    if (data?.format !== "text" || typeof data.text !== "string") return "文字ファイルの形式が不正です";
    const bytes = new TextEncoder().encode(data.text);
    if (data.bytes !== undefined && data.bytes !== bytes.byteLength) return "文字ファイルの容量が一致しません";
    if (data.unverified) return "保存時に文字ファイルのチェックサムを記録できませんでした";
    if (!data.checksummed && data.sha256 === undefined) return;
    let hash;
    try { hash = await sha256Hex(bytes); }
    catch { throw new ChecksumUnavailable("文字ファイルのチェックサムを計算できませんでした。再試行してください。"); }
    if (data.sha256 !== hash) return "文字ファイルのチェックサムが一致しません";
  }

  return {
    partialSnapshot, samePartialState, samePartList, samePartialRecording, sameLegacy,
    recordingHashes, verifyRecording, ChecksumUnavailable, recordingKeyMatches,
    hasRecordingChecksum, recordingFormatError, checkRecordingContents,
    recordingPartError, recordingStructure, joinRecording, pendingBytes, pendingText, textProblem
  };
}
