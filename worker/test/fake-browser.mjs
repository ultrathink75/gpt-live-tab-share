// public/index.html のスクリプトを、happy-dom と「偽のブラウザ機能」の上で動かすための部品。
// 画面共有・マイク・WebRTC・MediaRecorder・フォルダ・サーバーの返事は、すべて代わりのもの（通信はしない）。
import { readFileSync } from "node:fs";
import { startStudio } from "../../public/studio.mjs";
import { Window } from "happy-dom";
import { IDBKeyRange } from "fake-indexeddb";

export const MB = 1024 * 1024;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(cond, ms = 14_000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (cond()) return true;
    await sleep(20);
  }
  return false;
}

const html = readFileSync(new URL("../../public/index.html", import.meta.url), "utf8");

// ページの長い待ち時間だけを短くして試す（接続待ち 30 秒、R2 の返事 60 秒、録画の送信 120 秒、日記 180 秒）
const SHORTENED = new Map([[10_000, 400], [30_000, 400], [60_000, 400], [120_000, 400], [180_000, 400]]);

class Track extends EventTarget {
  readyState = "live";
  constructor(kind) { super(); this.kind = kind; }
  stop() { this.readyState = "ended"; }
}
class FakeMediaStream {
  constructor(tracks = []) { this.tracks = tracks; }
  getTracks() { return this.tracks; }
  getAudioTracks() { return this.tracks.filter((t) => t.kind === "audio"); }
  getVideoTracks() { return this.tracks.filter((t) => t.kind === "video"); }
}
class FakeChannel extends EventTarget {
  readyState = "open";
  sent = [];
  send(text) { this.sent.push(JSON.parse(text)); }
  close() { this.readyState = "closed"; }
}
class FakeAudioContext {
  createAnalyser() { return { fftSize: 0, getFloatTimeDomainData() {} }; }
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createMediaStreamDestination() { return { stream: new FakeMediaStream([new Track("audio")]) }; }
  async resume() {}
}

// 選んだフォルダを覚える IndexedDB の代わり（何も覚えていないが、保存は成功する）
const fakeIndexedDB = {
  open() {
    const req = {};
    setTimeout(() => {
      req.result = {
        transaction() {
          const tx = {
            objectStore: () => ({
              get() { const r = {}; setTimeout(() => r.onsuccess?.()); return r; },
              put() {},
            }),
          };
          setTimeout(() => tx.oncomplete?.());
          return tx;
        },
      };
      req.onsuccess();
    });
    return req;
  },
};

/**
 * ページを開く。
 * @param {{ folder?: boolean, r2?: boolean, rec?: boolean, patience?: number }} opts フォルダを選ぶか、R2 に置くか、自動で録画するか
 */
export async function openPage({ storage, userId, folder = false, r2 = true, rec = false, patience = 2000, offline = false, db = fakeIndexedDB, locks, channel, prefix = "files/", sessionStorage, BlobClass = Blob } = {}) {
  // 試験から変えたり確かめたりする状態
  const st = {
    displaySurface:"browser", displayRequests:[], sentTracks:[],
    sessionMode: "ok",      // "ok" | "net"（通信の失敗）| "429"（上限）| "hang"（返事が来ない）
    putAttempts: 0, putFailures: 0, putHold: null, fixedTime: null,
    clockOffset: 0,         // ページの時計を進めるミリ秒
    limitsHold: null,       // 今日の残りの返事を待たせる Promise
    limits: { enabled: false },
    diaryHold: null,        // 日記の返事を待たせる Promise
    partHold: null,         // R2 への送信を待たせる Promise
    createHold: null,       // R2 の録画の開始を待たせる Promise
    createFails: false,
    createFailures: 0, completeFailures: 0,   // 録画の開始・仕上げを、この回数だけ一時エラーにする
    diaryReply: { diary: "日記" },
    partFails: () => false, // (part) => R2 への送信を失敗させるか
    folderWriteFails: false,
    sessions: [], diaries: [], puts: [], parts: [], completed: [], aborted: 0,
    connections: [], recorders: [], screenTracks: [], mics: [], micFails: false, offline, prefix, files: {}, closedFiles: [], downloads: [],
  };

  // HTML は表示だけに使い、下でページごとの模擬環境を渡して起動する。
  const w = new Window({ url: "https://coach.test/", settings: { disableJavaScriptFileLoading: true } });
  if (sessionStorage) Object.defineProperty(w,"sessionStorage",{value:sessionStorage});
  if (channel) Object.defineProperty(w, "BroadcastChannel", {value:channel});
  w.document.write(html);
  const $ = (id) => w.document.getElementById(id);
  for (const id of ["preview", "audio"]) {
    let src = null;
    Object.defineProperty($(id), "srcObject", { get: () => src, set: (v) => { src = v; } });
    $(id).play = async () => {};
  }
  Object.defineProperty(w, "isSecureContext", { value: true, configurable: true });

  class FakePeer extends EventTarget {
    iceGatheringState = "complete";
    connectionState = "new";
    constructor() { super(); st.connections.push(this); }
    addTrack(track) { this.micTrack = track; return { replaceTrack: async (t) => { this.micTrack = t; } }; }
    addTransceiver() { return { currentDirection: "sendonly", sender: { replaceTrack: async track => { if (!track && st.failPause) throw new Error("pause"); st.sentTracks.push(track); }, getParameters: () => ({}) } }; }
    createDataChannel() { return (this.channel = new FakeChannel()); }
    async createOffer() { return {}; }
    async setLocalDescription() { this.localDescription = { sdp: "m=video" }; }
    async setRemoteDescription() { this.answered = true; }
    close() {}
  }
  class FakeRecorder {
    state = "inactive";
    mimeType = "video/webm";
    static isTypeSupported(m) { return m === "video/webm"; }
    constructor() { st.recorders.push(this); }
    start() { this.state = "recording"; }
    stop() {
      if (this.state === "inactive") return;
      this.state = "inactive";
      setTimeout(() => this.onstop(), 0);
    }
    /** 録画のかけらを出す */
    emit(bytes) { this.ondataavailable({ data: new Blob([new Uint8Array(bytes)]) }); }
    /** ブラウザの都合で録画が止まる */
    crash() { this.state = "inactive"; this.onerror?.({ error: new Error("crash") }); this.onstop(); }
  }
  w.MediaRecorder = FakeRecorder;

  const directory = (name) => ({
    name,
    queryPermission: async () => "granted",
    getDirectoryHandle: async (child) => directory(child),
    removeEntry: async () => {},
    getFileHandle: async (file) => {
      const broken = () => st.folderWriteFails && /\.(webm|mp4)$/.test(file);
      return {
        getFile:async()=>Object.assign(new Blob(st.files[name+"/"+file] ?? []),{lastModified:st.localModified ?? 1}),
        createWritable: async () => {
          await st.beforeOpen?.(file);
          return {
            abort: async () => { st.abortedFile = file; },
            write: async (data) => {
              await st.beforeWrite?.(file);
              if (broken()) throw new Error("disk full");
              (st.files[`${name}/${file}`] ??= []).push(data);
            },
            close: async () => {
              await st.beforeClose?.(file);
              if (broken()) throw new Error("errored");
              st.closedFiles.push(`${name}/${file}`);
            },
          };
        },
      };
    },
  });
  w.showDirectoryPicker = async () => directory("root");

  const navigator = {
    storage,
    get onLine() { return !st.browserOffline; },
    locks,
    mediaDevices: {
      getDisplayMedia: async options => {
        st.displayRequests.push(options);
        if (st.cancelPicker) throw new DOMException("cancelled","NotAllowedError");
        const t = new Track("video");
        const displaySurface = st.displaySurface;
        t.getSettings = () => ({displaySurface});
        st.screenTracks.push(t);
        return new FakeMediaStream([t]);
      },
      getUserMedia: async () => {
        if (st.micFails) throw new DOMException("no mic", st.micFails === true ? "NotFoundError" : st.micFails);
        const t = new Track("audio");
        st.mics.push(t);
        return new FakeMediaStream([t]);
      },
    },
  };

  const reply = (status, body) => new Response(JSON.stringify(body), { status });
  // 本物の fetch と同じく、signal で打ち切れるようにする
  function fetch(path, init = {}) {
    const aborted = new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    return Promise.race([respond(path, init), aborted]);
  }
  async function respond(path, init) {
    if (st.offline) throw new TypeError("Failed to fetch");   // 通信切れ。Access のログイン切れも同じ形で失敗する
    const url = new URL(path, "https://coach.test");
    const name = url.searchParams.get("name");
    const key = st.prefix + name;
    if (st.respond) { const override = await st.respond(url,init); if (override) return override; }
    if (st.badAction === url.pathname) return new Response("<html>login</html>");
    switch (url.pathname) {
      case "/api/config":
        return reply(200, { userId, store: !!st.prefix, storePrefix: st.prefix, voices: ["marin"], levels: { user: "u" }, talks: { hint: "h" }, searchPresets: { web: "w", custom: "custom" } });
      case "/api/session":
        st.sessions.push(JSON.parse(init.body));
        if (st.sessionMode === "hang") return new Promise(() => {});
        if (st.sessionMode === "net") throw new TypeError("network");
        if (st.sessionMode === "timeout") return reply(504, { code:"UPSTREAM_TIMEOUT", error:"応答が時間切れになりました" });
        if (st.sessionMode === "429") return reply(429, { error: "上限" });
        return reply(201, { rid: "rid" + st.sessions.length, session: { id: "sess" }, transport: { sdp: "answer" } });
      case "/api/limits":
        await st.limitsHold;
        return reply(200, st.limits);
      case "/api/diary":
        st.diaries.push(JSON.parse(init.body));
        await st.diaryHold;
        if (st.diaryStatus) return reply(st.diaryStatus, { error: "OpenAI の認証" });
        return reply(200, st.diaryReply);
      case "/api/store/put":
        st.putAttempts++;
        if (st.putFailures > 0) { st.putFailures--; return reply(503, { error: "一時エラー" }); }
        await st.putHold;
        st.puts.push({ name, body: init.body });
        return reply(200, { ok: true, key, size: new Blob([init.body]).size });
      case "/api/store/mpu-create":
        await st.createHold;
        if (st.createFailures > 0) { st.createFailures--; return reply(503, { error: "R2" }); }
        if (st.createFails) return reply(500, { error: "R2" });
        return reply(200, { ok: true, key, uploadId: "upload", recordingId: "mock-recording" });
      case "/api/store/mpu-part": {
        await st.partHold;
        const part = Number(url.searchParams.get("part"));
        if (st.partFails(part)) return reply(500, { error: "R2" });
        st.inspectPart?.(init.body);
        st.parts.push({ name, part, size: init.body.size });
        return reply(200, { ok: true, key, size: init.body.size, partNumber: part, etag: `etag${part}` });
      }
      case "/api/store/mpu-complete":
        if (st.completeFailures > 0) { st.completeFailures--; return reply(503, { error: "R2" }); }
        st.completed.push({ name, parts: JSON.parse(init.body).parts.length });
        return reply(200, { ok: true, key, recordingId: JSON.parse(init.body).recordingId, size: st.resultSize ?? st.parts.filter(x => x.name === name).reduce((n, x) => n+x.size, 0) });
      case "/api/store/mpu-abort":
        st.aborted++;
        return reply(200, { ok: true, key });
      default:
        return reply(200, { enabled: false });
    }
  }

  class PageDate extends Date {
    constructor(...args) { if (args.length) super(...args); else super((st.fixedTime ?? Date.now()) + st.clockOffset); }
    static now() { return (st.fixedTime ?? Date.now()) + st.clockOffset; }
  }
  const globals = {
    Blob:BlobClass,
    window: w, document: w.document, navigator, localStorage: w.localStorage, fetch,
    RTCPeerConnection: FakePeer, RTCRtpSender: { getCapabilities: () => null }, MediaStream: FakeMediaStream,
    MediaRecorder: FakeRecorder, AudioContext: FakeAudioContext, indexedDB: db, IDBKeyRange, Date: PageDate,
    URL: { createObjectURL: (blob) => { st.downloads.push(blob); return "blob:test"; }, revokeObjectURL() {} },
    Option: function (text, value) {
      const o = w.document.createElement("option");
      o.textContent = text;
      o.value = value;
      return o;
    },
    setTimeout: (fn, ms, ...args) => setTimeout(fn, SHORTENED.get(ms) ?? ms, ...args),
    // ページの定期処理が、試験の終わりを妨げないようにする
    setInterval: (fn, ms) => setInterval(fn, ms).unref(),
  };
  const { pauseVideo: pause } = startStudio(globals, { temporaryRetryMs: patience });

  await until(() => offline ? !$("netAlert").classList.contains("hidden") : !$("start").disabled);
  $("saveR2").checked = r2;
  $("autoRec").checked = rec;
  $("saveLocal").checked = false;
  if (folder) {
    $("pickFolder").click();
    await until(() => $("folderName").textContent.includes("保存します"));
  }

  const current = () => st.connections.at(-1);
  const event = (e) => current().channel.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(e) }));
  const answeredAfter = (n, ms) => until(() => st.connections.length > n && current().answered, ms);
  return {
    st, $, window: w, pause,
    /** 「はじめる」を押し、サーバーの返事が届くまで（session.started はまだ来ない） */
    async connect() {
      const n = st.connections.length;
      $("start").click();
      await answeredAfter(n);
    },
    async start() {
      await this.connect();
      event({ type: "session.started" });
      await sleep(50);
    },
    say: (text) => event({ type: "session.input_transcript.delta", delta: text, start_ms: 0, end_ms: 1 }),
    coachSays: (text) => event({ type: "session.output_transcript.delta", delta: text, start_ms: 0, end_ms: 1 }),
    /** 会話がおわる */
    async finish() { event({ type: "session.closed" }); await sleep(60); },
    /** 接続が切れる */
    drop() {
      const c = current();
      c.connectionState = "failed";
      c.dispatchEvent(new Event("connectionstatechange"));
    },
    /** つなぎ直しを待つ。つながらなければ false */
    async reconnected() {
      const n = st.connections.length;
      if (!(await answeredAfter(n, 6000))) return false;
      event({ type: "session.started" });
      await sleep(50);
      return true;
    },
    async saveText() { $("saveText").click(); await sleep(50); return st.puts.at(-1); },
    /** ページを閉じようとしたとき、確認が出るか */
    asksBeforeClose() {
      const e = new w.Event("beforeunload", { cancelable: true });
      w.dispatchEvent(e);
      return e.defaultPrevented;
    },
  };
}
