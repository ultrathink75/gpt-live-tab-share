// File System Access の処理自体は停止できない。期限後は次の書き込みに進まない。
export function abortWriter(writer) {
  try { Promise.resolve(writer?.abort?.()).catch(() => {}); } catch {}
}
function timeout(uncertain) {
  return Object.assign(new Error(uncertain
    ? "保存結果未確認です。フォルダの内容を確認してください。"
    : "フォルダの応答がありません。"), { name:"TimeoutError", localTimeout:true, uncertain });
}
export async function bounded(timer, operation, ms = 30000, uncertain = false) {
  let id;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      id = timer(() => reject(timeout(uncertain)), ms);
    })]);
  } finally { clearTimeout(id); }
}
export async function openWriter(timer, getDir, session, name, signal) {
  let expired = false;
  const stopped = () => expired || signal?.aborted;
  const open = async () => {
    const dir = await getDir(session);
    if (!dir || stopped()) return {};
    const handle = await dir.getFileHandle(name, {create:true});
    if (stopped()) return {};
    const writer = await handle.createWritable();
    if (stopped()) { abortWriter(writer); return {}; }
    return {dir, writer, handle};
  };
  if (!signal) {
    try { return await bounded(timer, open(), 10000); }
    finally { expired = true; }
  }
  let cancel;
  const cancelled = new Promise(resolve => { cancel = () => resolve({}); });
  signal.addEventListener("abort", cancel, {once:true});
  try { return await bounded(timer, Promise.race([open(), cancelled]), 10000); }
  finally {
    expired = true;
    signal.removeEventListener("abort", cancel);
  }
}
export async function writeText(timer, getDir, session, name, text) {
  // close が遅れて確定すると、新しい文字起こしを古い版に戻してしまう。
  const closing = session.localClosing ??= new Set();
  if (closing.has(name)) throw timeout(true);
  const {writer,handle} = await openWriter(timer, getDir, session, name);
  try { await bounded(timer, writer.write(text)); }
  catch (e) { abortWriter(writer); throw e; }
  closing.add(name);
  const commit = Promise.resolve().then(() => writer.close()).finally(() => closing.delete(name));
  await bounded(timer, commit, 30000, true);
  rememberLocal(timer,session,name,handle,new Blob([text]).size);
}

// ファイル本体を RAM に複製せず、確定時の File と更新日時を保持する。
export function rememberLocal(timer,session,name,handle,size) {
  if (!session.r2 || !handle?.getFile) return;
  const files=session.localFiles ??= new Map();
  files.set(name,bounded(timer,Promise.resolve().then(()=>handle.getFile()),10000)
    .then(file=>file.size===size ? {file,handle} : null).catch(()=>null));
}
export async function localCopy(timer,snapshot) {
  const saved=await snapshot;
  if (!saved) throw new Error("PC の保存内容を確認できません。履歴で照合してください。");
  const current=await bounded(timer,saved.handle.getFile(),10000);
  if (current.size!==saved.file.size || current.lastModified!==saved.file.lastModified)
    throw new Error("PC のファイルが変更されたため再送信を止めました。");
  return saved.file;
}
