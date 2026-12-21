export function createPendingStore({ indexedDB, IDBKeyRange, navigator, Blob }, integrity) {
  const {
    partialSnapshot, samePartList, samePartialState, recordingKeyMatches, recordingPartError,
    hasRecordingChecksum, joinRecording, pendingBytes, recordingFormatError
  } = integrity;
  const rescueAvailable = !!navigator.locks && typeof indexedDB !== "undefined" && typeof IDBKeyRange !== "undefined";
  function transact(mode, request) {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open("tab-coach-pending", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("files");
      open.onerror = () => reject(open.error);
      open.onblocked = () => reject(new Error("一時保存用のデータベースを開けません。"));
      open.onsuccess = () => {
        const db = open.result;
        let tx;
        try {
          tx = db.transaction("files", mode);
          const req = request(tx.objectStore("files"));
          tx.oncomplete = () => resolve(req.result);
          tx.onabort = () => reject(tx.error ?? new Error("端末の一時保存処理が中断されました。"));
        } catch (error) {
          // 同期例外でも、それまでに登録した書き込みを確定させない。
          tx?.abort();
          reject(error);
        }
        finally { db.close(); }
      };
    });
  }
  const read = request => transact("readonly", request);
  const write = request => transact("readwrite", request);
  const get = key => read(files => files.get(key));
  function finalizeText(data, key) {
    return write(files => {
      // 確定版の書き込みと下書きの削除は同じトランザクションで行う。
      const result = files.put(data, key);
      files.delete([...key, 0]);
      return result;
    });
  }

  const rescueKey = (session, file) => [session.keepLocalRecording ? "pc:"+session.owner : session.storePrefix, session.name, file];
  const rescueLock = key => "tab-coach-pending/" + JSON.stringify(key);
  // [利用者, 会話, ファイル] の直下に連番で断片を置く。親キーは正常停止後だけ作る。
  // 従来の一括保存した Blob と文字列も同じ親キーから読める。
  const chunkRange = key => IDBKeyRange.bound([...key, 1], [...key, Infinity]);
  // 番号付きの録画断片や下書きとは別のキーで、R2 で確認できた送信だけを記録する。
  const receiptKey = key => [...key, "sent"];
  const sentInTab = new Map();
  // 旧形式の印は true。新しい確定版では送信した控えの識別子も保存する。
  function sentReceipt(copyId) {
    return {copyId:copyId ?? null};
  }
  function receiptMatches(receipt, copyId) {
    return receipt === true || receipt?.copyId === (copyId ?? null);
  }
  function sentHere(key, copyId) {
    return receiptMatches(sentInTab.get(rescueLock(key)),copyId);
  }
  function rememberSent(key, copyId) {
    sentInTab.set(rescueLock(key),sentReceipt(copyId));
  }
  function sentForVersion(key, copyId, receipt) {
    return receiptMatches(receipt,copyId) || sentHere(key,copyId);
  }
  function partialParts(files,key,ready) {
    const range = chunkRange(key);
    const keys = files.getAllKeys(range);
    const values = files.getAll(range);
    const result = {};
    values.onsuccess = () => {
      const parts = values.result.map((data,i)=>partialSnapshot(data,keys.result[i][3]));
      result.result = parts;
      ready?.(parts,values.result.at(-1));
    };
    return result;
  }
  // 削除と同じトランザクションで、確定版の有無と全断片の管理情報を再確認する。
  function removePartialRecords(files,key,before) {
    const result = {result:false};
    const parent = files.getKey(key);
    function removeIfUnchanged(same) {
      if (parent.result !== undefined || !same) return;
      removeFileRecords(files,key);
      result.result = true;
    }
    if (Array.isArray(before)) {
      partialParts(files,key,now=>removeIfUnchanged(samePartList(before,now)));
    } else {
      const draft = files.get([...key,0]);
      draft.onsuccess = () => removeIfUnchanged(draft.result !== undefined &&
        samePartialState(before,partialSnapshot(draft.result,0)));
    }
    return result;
  }
  // 送信中と印の記録後のどちらで差し替わっても、別の版には書き込まない。
  function updatePendingVersion(files, method, key, copyId, expectedText, partialState) {
    if (method === "removeFile" && partialState) return removePartialRecords(files,key,partialState);
    const result = {result:false};
    const record = files.get(key);
    record.onsuccess = () => {
      if ((record.result?.copyId ?? null) !== (copyId ?? null)) return;
      if (expectedText !== undefined) {
        const current = record.result?.format === "text" ? record.result.text : record.result;
        if (current !== expectedText) return;
      }
      result.result = true;
      if (method === "removeFile") removeFileRecords(files,key);
      else if (record.result !== undefined) files.put(sentReceipt(copyId),receiptKey(key));
      else {
        // 未完了の録画や下書きには親レコードがない。
        const part = files.getKey(IDBKeyRange.bound([...key,0],[...key,Infinity]));
        part.onsuccess = () => {
          if (part.result !== undefined) files.put(sentReceipt(null),receiptKey(key));
        };
      }
    };
    return result;
  }
  async function alreadySent(key,copyId) {
    if (sentHere(key,copyId)) return true;
    return receiptMatches(await get(receiptKey(key)),copyId);
  }
  // 同じファイル名の未知のキーを残す。キーの確認と削除は同じ書き込みトランザクション内で行う。
  function removeFileRecords(files, key) {
    const keys = files.getAllKeys(IDBKeyRange.bound(key, [...key, []]));
    keys.onsuccess = () => {
      // 正規のキーが連続する範囲をまとめ、録画断片ごとの削除要求を避ける。
      let first, last;
      for (const candidate of keys.result) {
        if (validPendingKey(candidate)) {
          first ??= candidate;
          last = candidate;
        } else if (first) {
          files.delete(IDBKeyRange.bound(first,last));
          first = undefined;
        }
      }
      if (first) files.delete(IDBKeyRange.bound(first,last));
    };
  }
  async function removePending(key,copyId,expectedText,partialState) {
    if (!await write(files => updatePendingVersion(files, "removeFile", key, copyId, expectedText, partialState))) return false;
    sentInTab.delete(rescueLock(key));
    return true;
  }
  function recordingParts(files, key, ready) {
    const range = chunkRange(key);
    const keys = files.getAllKeys(range);
    const parts = files.getAll(range);
    parts.onsuccess = () => {
      const invalid = keys.result.findIndex((key,i)=>!recordingKeyMatches(key,i+1));
      if (invalid >= 0) parts.result[invalid] = null;
      ready?.(parts.result);
    };
    return parts;
  }
  // 未完了の録画には親レコードがないため、断片自体にも照合値の有無を記録する。
  // 識別子のない確定版だけ、一覧取得時の文字列または不変の Blob を保持する。
  // 断片形式も同じ読み取りトランザクション内で参照を集める。
  function snapshotLegacy(files, key, data, target, verifyParts = false) {
    if (data?.copyId) return;
    if (data?.format === "chunks") {
      recordingParts(files,key,parts => {
        try {
          target.legacy = joinRecording(key, data, parts);
          if (verifyParts && (data.checksummed || parts.some(hasRecordingChecksum)))
            target.parts = parts;
        }
        catch { target.legacy = null; } // 欠損した控えも一覧から削除できるようにする。
      });
    } else target.legacy = data?.format === "text" ? data.text : data;
  }
  // 動画を組み立てずに断片を確認。非同期の照合は読み取りトランザクション終了後に行う。
  function checkRecordingParts(files, meta, check, signal) {
    let count = 0, bytes = 0;
    const parts = [];
    let checksummed = meta.checksummed;
    const scan = files.openCursor(chunkRange(check.item.key));
    scan.onsuccess = () => {
      if (signal.aborted || check.reason) return;
      const cursor = scan.result;
      if (!cursor) {
        if (!count || count !== meta.count || bytes !== meta.bytes)
          check.broken = "録画の断片数またはサイズが一致しません";
        else if (checksummed) check.parts = parts;
        return;
      }
      const part = cursor.value;
      check.broken = !recordingKeyMatches(cursor.key,count+1) ? "録画の一部が見つかりません（断片 " + (count+1) + "）" :
        recordingPartError(part,count+1,bytes);
      if (check.broken) return;
      if (hasRecordingChecksum(part)) checksummed = true;
      parts.push(part);
      count++;
      bytes += part.blob.size;
      cursor.continue();
    };
  }
  // 照合後の変更は各ファイルの送信直前に再確認する。
  function checkPendingBatch(files, selected, signal) {
    const result = selected.map(item => {
      const check = {item};
      const saved = files.get(item.key);
      saved.onsuccess = () => {
        const data = saved.result;
        if (data === undefined) check.reason = "確定版がなくなりました";
        else if (item.copyId !== data?.copyId || item.updatedAt !== data?.updatedAt || item.bytes !== pendingBytes(data))
          check.reason = "保存内容が更新されました";
        else if (/\.(md|vtt)$/.test(item.key[2])) {
          check.text = data;
          snapshotLegacy(files, item.key, data, check);
        }
        else {
          check.broken = recordingFormatError(data);
          if (check.broken) return;
          if (data.unverified) check.broken = "録画のチェックサムが記録されていません";
          else if (data.copyId && data.format === "chunks") checkRecordingParts(files,data,check,signal);
          else snapshotLegacy(files, item.key, data, check, true);
        }
      };
      const receipt = files.get(receiptKey(item.key));
      receipt.onsuccess = () => {
        if (sentForVersion(item.key,item.copyId,receipt.result)) check.reason = "R2送信済みです";
      };
      return check;
    });
    return {result};
  }
  // 短いキーから次のファイルへ飛ぶと、同じ利用者・会話の正常な控えまで飛ばしてしまう。
  function validPendingKey(key) {
    const [,folder,file,part] = key;
    if (typeof folder !== "string" || !folder || typeof file !== "string" || !file) return false;
    if (key.length === 3) return true;
    if (key.length !== 4) return false;
    if (part === "sent") return true;
    return /\.(md|vtt)$/.test(file) ? part === 0 : Number.isSafeInteger(part) && part > 0;
  }
  function validPendingMetadata(data) {
    const {updatedAt,copyId,unverified} = data ?? {};
    return (updatedAt == null || (Number.isSafeInteger(updatedAt) && updatedAt >= 0 && updatedAt <= 8640000000000000)) &&
      (copyId == null || typeof copyId === "string") &&
      (unverified == null || unverified === "text" || Number.isSafeInteger(unverified));
  }
  // 同じ読み取りトランザクションで一覧と比較用の参照を取得する。
  function pendingIndex(files, prefix) {
    const result = {rows:[], skipped:0};
    const range = IDBKeyRange.bound([prefix], [prefix, []]);
    const scan = files.openKeyCursor(range);
    scan.onsuccess = () => {
      const cursor = scan.result;
      if (!cursor) return;
      if (!validPendingKey(cursor.key)) {
        result.skipped++;
        cursor.continue();
        return;
      }
      const key = cursor.key.slice(0,3);
      if (cursor.key[3] === "sent") { cursor.continue(); return; }
      const partial = cursor.key.length > 3;
      const incompleteVideo = partial && cursor.key[3] !== 0;
      const row = { key, partial, bytes:0 };
      const receipt = files.get(receiptKey(key));
      function addRow(data,parts) {
        if (!validPendingMetadata(data)) {
          result.skipped++;
          return;
        }
        result.rows.push(row);
        row.updatedAt = data?.updatedAt;
        row.copyId = data?.copyId;
        row.sent = sentForVersion(key,row.copyId,receipt.result);
        row.unverified = data?.unverified;
        if (partial) row.partialState = parts ?? partialSnapshot(data,0);
        else snapshotLegacy(files, key, data, row);
        row.bytes = parts ? parts.reduce((sum,part)=>sum+(part.blob?.size || 0),0) : pendingBytes(data) ?? 0;
      }
      if (incompleteVideo) partialParts(files,key,(parts,last)=>addRow(last,parts));
      else {
        const read = files.get(cursor.key);
        read.onsuccess = () => addRow(read.result);
      }
      cursor.continue([...key, []]);
    };
    return {result};
  }

  return {
    rescueAvailable, rescueKey, rescueLock, get, finalizeText,
    put: (data, key) => write(files => files.put(data, key)),
    markSent: (key, copyId, expectedText) => write(files => updatePendingVersion(files, "markSent", key, copyId, expectedText)),
    partialParts: key => read(files => partialParts(files, key)),
    recordingParts: key => read(files => recordingParts(files, key)),
    lastPart: key => read(files => files.openCursor(chunkRange(key), "prev")),
    index: prefix => read(files => pendingIndex(files, prefix)),
    checkBatch: (items, signal) => read(files => checkPendingBatch(files, items, signal)),
    alreadySent, sentHere, rememberSent, removePending
  };
}
