export function createTranscript(browser, {
  ui, fmtTime, pad2, getSession, onSpoken, onSpeech
}) {
  const { document, Date, setTimeout } = browser;
  let captionTimer;
  let records = [];     // 会話ごとに新しい配列にする（つなぎ直しでは続ける）  { who: "you"|"ai"|"note", el, at: Date }
  let bubbleSeq = 0;
  const speakers = {
    you: { bubble: null, seq: 0, lastEnd: -Infinity },
    ai: { bubble: null, seq: 0, lastEnd: -Infinity },
  };
  function resetSpeakers() {
    for (const s of Object.values(speakers)) { s.bubble = null; s.lastEnd = -Infinity; }
  }
  function following() {
    const log = ui.transcript;
    return !document.getElementById?.("speechQuery")?.value?.trim() &&
      log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  }
  function addDelta(who, delta, startMs, endMs) {
    const follow = following();
    const currentSession = getSession();
    const s = speakers[who];
    const other = speakers[who === "you" ? "ai" : "you"];
    if (!s.bubble || other.seq > s.seq || (startMs ?? 0) - s.lastEnd > 1500) {
      s.bubble = document.createElement("div");
      s.bubble.className = "bubble " + who;
      s.seq = ++bubbleSeq;
      const label = document.createElement("small");
      const at = new Date();
      label.textContent = `${who === "you" ? "あなた" : "コーチ"}　${fmtTime(at)}`;
      s.bubble.append(label, document.createTextNode(""));
      ui.transcript.append(s.bubble);
      s.rec = { who, el: s.bubble.lastChild, at, endAt: at };
      records.push(s.rec);
      ui.saveText.disabled = false;
      ui.makeDiary.disabled = !!currentSession?.writingDiary;
    }
    s.bubble.lastChild.textContent += delta;
    s.rec.endAt = new Date();
    if (currentSession) {
      currentSession.spoken = ++currentSession.version;
      onSpoken(currentSession);
    }
    s.lastEnd = Math.max(s.lastEnd, endMs ?? startMs ?? 0);
    if (follow) ui.transcript.scrollTop = ui.transcript.scrollHeight;
    if (who === "ai") {
      showCaption(s.bubble.lastChild.textContent);
    } else onSpeech();
  }
  function showCaption(text) {
    ui.caption.textContent = text.slice(-140);
    ui.caption.classList.add("show");
    ui.miniCaption.textContent = text.slice(-400);
    ui.miniCaption.scrollTop = ui.miniCaption.scrollHeight;
    clearTimeout(captionTimer);
    captionTimer = setTimeout(() => ui.caption.classList.remove("show"), 9000);
  }
  function addNote(text) {
    const follow = following();
    const currentSession = getSession();
    const el = document.createElement("div");
    el.className = "note";
    el.textContent = text;
    ui.transcript.append(el);
    records.push({ who: "note", el, at: new Date() });
    if (follow) ui.transcript.scrollTop = ui.transcript.scrollHeight;
    if (currentSession) currentSession.version++;
  }
  // サーバーが使う分（1 件の長さと件数）だけを送る。長い会話で本文が大きくなりすぎないようにするため
  function recordsForServer({ notes = false, maxItems, maxChars }) {
    return records.filter((r) => (notes || r.who !== "note") && r.el.textContent.trim())
      .slice(-maxItems)
      .map((r) => ({ who: r.who, text: r.el.textContent.trim().slice(0, maxChars), time: fmtTime(r.at) }));
  }
  // 文字起こし（Markdown）
  function transcriptMarkdown() {
    const currentSession = getSession();
    const first = records[0]?.at ?? new Date();
    const head = [`# 文字起こし ${first.toLocaleString("ja-JP")}`, ""];
    if (currentSession.project) head.push(`- 案件：${currentSession.project}`);
    if (currentSession.site.trim()) head.push(`- サイト・アプリ：${currentSession.site.trim()}`);
    if (currentSession.os) head.push(`- OS：${currentSession.os}`);
    if (currentSession.focus.trim()) head.push(`- やりたかったこと：${currentSession.focus.trim()}`);
    if (head.length > 2) head.push("");
    const body = records.filter((r) => r.el.textContent.trim()).map((r) =>
      r.who === "note" ? `- [${fmtTime(r.at)}] _${r.el.textContent.trim()}_` : `- [${fmtTime(r.at)}] **${r.who === "you" ? "あなた" : "コーチ"}**：${r.el.textContent.trim()}`);
    return [...head, ...body, ""].join("\n");
  }
  function vttTime(ms) {
    const t = Math.max(0, Math.round(ms));
    const h = Math.floor(t / 3600000), m = Math.floor((t % 3600000) / 60000), s = Math.floor((t % 60000) / 1000);
    return `${pad2(h)}:${pad2(m)}:${pad2(s)}.${String(t % 1000).padStart(3, "0")}`;
  }
  // 録画に合わせた字幕（WebVTT）。この録画のあいだの発言だけを、録画の始まりからの時間で並べる
  function buildVtt(r) {
    const end = r.endedAt || Date.now();
    const cues = r.records.filter((x) => x.who !== "note" && x.el.textContent.trim() && +x.at >= r.startedAt && +x.at <= end);
    const lines = ["WEBVTT", ""];
    cues.forEach((x, i) => {
      const s = +x.at - r.startedAt;
      const e = Math.max(+(x.endAt ?? x.at) - r.startedAt, s + 1500);
      lines.push(String(i + 1), `${vttTime(s)} --> ${vttTime(e)}`, `${x.who === "you" ? "あなた" : "コーチ"}：${x.el.textContent.trim()}`, "");
    });
    return lines.join("\n");
  }

  function beginSession() {
    // 前の録画の保存処理は古い配列を参照し続ける。
    if (records.length) {
      const el = document.createElement("div");
      el.className = "note";
      el.textContent = "— ここまでは前の会話です（新しい記録には入りません） —";
      ui.transcript.append(el);
    }
    records = [];
    resetSpeakers();
    ui.saveText.disabled = true;
    ui.makeDiary.disabled = true;
    ui.caption.classList.remove("show");
    ui.miniCaption.textContent = "";
    clearTimeout(captionTimer);
  }

  return {
    beginSession, addDelta, addNote, resetSpeakers, recordsForServer, transcriptMarkdown,
    buildVtt, vttTime, get records() { return records; }
  };
}
