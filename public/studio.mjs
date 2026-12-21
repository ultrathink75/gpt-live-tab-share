import { createStudioSettings } from "./studio-settings.mjs";
import { setupPreview } from "./preview.mjs";
import { createWakeLock } from "./wake-lock.mjs";
import { createAccessRecovery } from "./access-recovery.mjs";
import { createDeviceTests, createSilenceMonitor } from "./media-health.mjs";
import { createCosts, createModeMeter, rates } from "./costs.mjs";
import { createUsageJournal } from "./usage-journal.mjs";
import { createDailyUsage } from "./daily-usage.mjs";
import { createCallMicrophone } from "./call-microphone.mjs";
import { createVideoShare } from "./video-share.mjs";
import { setupMiniWindow } from "./mini-window.mjs";
import { createDiagnostics } from "./diagnostics.mjs";
import { createNetwork } from "./network.mjs";
import { createRecording } from "./recording.mjs";
import { createRtc } from "./rtc.mjs";
import { createTranscript } from "./transcript.mjs";
import { createPending } from "./pending.mjs";
import { createFileStorage } from "./file-storage.mjs";
import { createSaveState } from "./save-state.mjs";
import { createTextSaves } from "./text-saves.mjs";
import { createDiary } from "./diary.mjs";
import { createSessionAudio } from "./session-audio.mjs";

export function startStudio(browser, { temporaryRetryMs } = {}) {
  const { window, document, navigator, fetch,
    MediaStream, AudioContext, Date, Option,
    setTimeout, setInterval } = browser;

  const $ = (id) => document.getElementById(id);
  // 小窓へ移した後も操作できるよう、移動前に参照を保持する。
  const miniMute = $("miniMute"), miniRec = $("miniRec"), miniPause = $("miniPause");
  const miniSave = $("miniSave"), miniTime = $("miniTime");
  const ui = {
    start: $("start"), stop: $("stop"), status: $("status"), videoStatus: $("videoStatus"), saveHint: $("saveHint"),
    screen: $("screen"), camera: $("camera"), stopVideo: $("stopVideo"), next: $("next"), quiet: $("quiet"), pip: $("pip"), fixMic: $("fixMic"),
    preview: $("preview"), previewOff: $("previewOff"),
    stateChip: $("stateChip"), liveBadge: $("liveBadge"), quietBadge: $("quietBadge"), timerChip: $("timerChip"),
    warn: $("warn"), searching: $("searching"), caption: $("caption"),
    meter: $("meter"), transcript: $("transcript"), log: $("log"), audio: $("audio"),
    settings: $("settings"),
    logBox: $("logBox"), checkBtn: $("checkBtn"), checkOut: $("checkOut"), saveText: $("saveText"),
    rec: $("rec"), recBadge: $("recBadge"), makeDiary: $("makeDiary"), diaryBox: $("diaryBox"), diaryText: $("diaryText"), copyDiary: $("copyDiary"),
    pickFolder: $("pickFolder"), folderName: $("folderName"), r2Note: $("r2Note"), savedList: $("savedList"), domainsRow: $("domainsRow"),
    miniHome: $("miniHome"), mini: $("mini"), miniState: $("miniState"), miniSearch: $("miniSearch"), miniCaption: $("miniCaption"),
    miniNext: $("miniNext"), miniQuiet: $("miniQuiet"), miniVideo: $("miniVideo"),
  };
  const {
    S, val, lockSettings, saveSettings, loadSettings, applyView, updateGuide,
    sessionBody, receiveHandoff, clearHandoff, selectedHandoff
  } = createStudioSettings(browser, {
    $, ui, isReady: () => ready, folderRemembered: () => storage.remembered,
    showSaveHint: () => showSaveHint()
  });
  S.timer.addEventListener("change", () => { if (ready) { setDeadline(); if (!deadline) ui.timerChip.classList.add("hidden"); } });
  S.keepAwake.addEventListener("change", () => { if (val("keepAwake")) void keepAwake(); else releaseWakeLock(); });
  // 会話の途中で「いまやりたいこと」を変えたら、コーチに伝える
  S.focus.addEventListener("change", () => {
    const f = val("focus").trim().slice(0, 200);
    if (ready && currentSession) { currentSession.focus = f; currentSession.version++; }
    if (ready) tellModel(`The caller updated their goal: ${f || "(cleared)"}`,
                         f ? `相手のいまやりたいことが変わりました：${f}。これからはこの目的に向けて案内してください。` : "相手のやりたいことの指定がなくなりました。");
  });

  const restorePreview = setupPreview(browser, $, ui);

  // はじめられなかった理由を、直し方と一緒に伝える
  function startErrorText(e) {
    switch (e?.name) {
      case "NotAllowedError": return "マイクを使う許可がありません。アドレスバーの左のアイコンからマイクを許可して、もう一度「はじめる」を押してください。許可しても使えないときは、パソコンの設定で、ブラウザにマイクの使用を許可してください。";
      case "OverconstrainedError": return "指定したマイクを使えません。セッション設定でマイクを選び直してください。";
      case "NotFoundError": return "マイクが見つかりません。マイクをつないでから、もう一度「はじめる」を押してください。";
      case "NotReadableError": return "マイクを使えません。ほかのアプリがマイクを使っていないか確かめて、もう一度「はじめる」を押してください。";
    }
    return e instanceof Error ? e.message : String(e);
  }

  // ===== サーバーの設定（/api/config）=====
  let storeEnabled = false, storePrefix, workOwner, lastLimits;
  let configured = false, initializing = false, configRetry;
  async function loadConfig() {
    if (configured || initializing) return;
    initializing = true;
    let cfg;
    clearTimeout(configRetry);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15000);
    try {
      const res = await appFetch("/api/config", { signal: ctl.signal });
      cfg = await res.json();
      if (!res.ok) throw new Error(cfg.error ?? `HTTP ${res.status}`);
      for (const select of [S.voice, S.level, S.talk, S.searchPreset]) select.replaceChildren();
      $("adminLink").hidden = !cfg.admin;
      for (const v of cfg.voices ?? ["marin"]) S.voice.add(new Option(v + (v === "harema" ? "（日本語・女性）" : v === "shida" ? "（日本語・男性）" : ""), v));
      for (const [k, label] of Object.entries(cfg.levels ?? {})) S.level.add(new Option(label, k));
      for (const [k, label] of Object.entries(cfg.talks ?? {})) S.talk.add(new Option(label, k));
      for (const [k, label] of Object.entries(cfg.searchPresets ?? {})) S.searchPreset.add(new Option(label, k));
      storeEnabled = !!cfg.store;
      storePrefix = cfg.storePrefix;
      S.level.value = "user";
      S.talk.value = "hint";
      S.searchPreset.value = "web";
      configured = true;
      journal.configure(cfg);
      costs.configure(cfg);
      workOwner=cfg.userId;
      receiveHandoff(cfg);
    } catch (e) {
      log("config error");
      ui.status.textContent = ["ACCESS_KEYS_UNAVAILABLE","ACCESS_TIMEOUT"].includes(cfg?.code)
        ? "ログイン確認サービスが一時的に応答できません。自動で再試行します。"
        : "設定を取得できません。通信とログインを確認してください。自動で再試行します。";
      configRetry = setTimeout(loadConfig, 15000);
      return;
    } finally { clearTimeout(timer); initializing = false; }
    loadSettings();
    if (!storeEnabled) { S.saveR2.checked = false; S.saveR2.disabled = true; ui.r2Note.textContent = "（R2 の設定と Access の利用者IDを確認してください）"; }
    if (!window.showDirectoryPicker) { S.saveLocal.checked = false; S.saveLocal.disabled = true; ui.pickFolder.disabled = true; ui.folderName.textContent = "このブラウザはフォルダへの保存に対応していません"; }
    else await restoreFolder();
    applyView();
    if (!window.isSecureContext) {
      ui.status.textContent = "このページは HTTPS（または localhost）で開いてください。マイクと画面共有が使えません。";
      return;
    }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      ui.status.textContent = "このブラウザは画面共有に対応していません。パソコンの Chrome か Edge で開いてください。";
      S.shareFirst.checked = false;
      S.shareFirst.disabled = true;
      updateGuide();
    } else {
      ui.status.textContent = "GPT-Live-1.2 が音声で案内します。画面の操作はご自身で行ってください。";
    }
    $("keepLocalRecording").disabled = !workOwner || !rescueAvailable || !window.showDirectoryPicker;
    rescueChoice.disabled = !storeEnabled || !rescueAvailable;
    if (!rescueAvailable || !workOwner) $("pcCopyHint").textContent = !workOwner ? "一時保存には Access の利用者 ID が必要です。" : "このブラウザでは一時保存を利用できません。";
    if (!rescueAvailable) $("pendingHint").textContent = "このブラウザでは送信待ちの一時保存を利用できません。";
    connectPendingTabs();
    void listPending();
    const blocked = cfg.db === false && cfg.d1Required === true;
    const notice = $("limitNotice");
    notice.hidden = !blocked;
    notice.textContent = blocked
      ? "利用記録の D1 が必須ですが、未設定です。会話や AI 処理は開始できません。管理者が設定した後に再読み込みしてください。"
      : "";
    ui.start.disabled = blocked;
    refreshLimits();
  }
  // ===== 状態 =====
  let ready = false, finalized = false, userEnding = false, closeTimeout, tickTimer, levelTimer;
  let quietMode = false, standbyPaused = false;
  let sessionRid = null, openaiSessionId = null, usageSeconds = 0, earlierSeconds = 0, startedAt = 0, lastUsagePost = 0;
  let deadline = 0, deadlineWhy = "", warned = new Set(), dailyDeadline = 0, quotaDay, refreshDayAt = 0;
  let reconnectTries = 0, connectedAt = 0;        // 続けて切れた回数と、最後につながった時刻
  let startSeq = 0;                 // はじめる操作の番号（やめたあとに続きが動かないように）
  let lastRid = null;                             // つなぎ直しを、別の 1 回と数えないための印（前の接続の rid）
  let reconnecting = false, reconnectTimer;       // つなぎ直しの最中か（待ち時間も含む）
  const MAX_RECONNECT = 3, STABLE_MS = 60_000;    // 1 分つながり続けたら、回数を数え直す
  const delegations = new Map();   // 調べもの中の id → 始まった時刻

  // ===== ログと文字起こし =====
  const loggedEvents = new Set(["session.started", "session.closed", "session.paused", "session.resumed",
    "session.delegation.created", "session.usage.updated", "response.event", "error", "session.error"]);
  function log(line) {
    if (!val("devMode")) return;
    ui.log.textContent = (new Date().toLocaleTimeString() + " " + line + "\n" + ui.log.textContent).slice(0, 40000);
  }
  const fmtTime = (d) => d.toLocaleTimeString("ja-JP", { hour12: false });

  // 新しい会話がつながったとき、記録と保存先のフォルダを新しくする（つなぎ直しでは呼ばない）。
  // 始めるのに失敗したときは前の会話をまだ保存できるよう、「はじめる」を押したときではなく、つながってから切り替える
  function beginRecords() {
    diagnostics.resetVideo();
    transcript.beginSession();
    $("bookmarks").replaceChildren();
    $("bookmarkNotice").textContent="";
    clearHandoff();
    recording.beginSession(val("autoRec"));
    currentSession = {
      owner:workOwner, recorded: 0, results: new Map(), ended: false, autoText: val("autoText"), storePrefix,
      name: folderStamp(new Date()) + "-" + crypto.randomUUID(),
      root: storage.selectedRoot,
      r2: storeEnabled && val("saveR2"),
      keepLocalRecording: !!workOwner && rescueAvailable && !!storage.selectedRoot && !(storeEnabled && val("saveR2")) && $("keepLocalRecording").checked,
      keepPending: storeEnabled && val("saveR2") && rescueAvailable && rescueChoice.checked, draftNames: new Set(),
      project: val("project").trim(), split: Number(val("split") || "10") * 60000, compactRecording:val("compactRecording"),
      site: val("site"), os: val("os"), focus: val("focus"),
      version: 0, spoken: 0, kept: 0,   // 内容の版、最後の発言の版、どこかに残せた版
      ...textSaves.createQueues(),
    };
    if (currentSession.project) {
      const session = currentSession;
      void trackSave(saveTextFile("project.json", JSON.stringify({ project: session.project }), { session }));
    }
    diary.beginSession();
  }

  function tellModel(thinking, instruction) {
    send({ type: "session.thinking.append", delegation_id: null, content: thinking });
    send({ type: "session.instructions.append", delegation_id: null, content: instruction + " このことは口に出して言わないでください。" });
  }
  function instruct(content) { return send({ type: "session.instructions.append", delegation_id: null, content }); }

  // ===== 警告の帯 =====
  let warnTimer;
  function showWarn(text, ms = 8000) {
    ui.warn.textContent = text;
    if (document.body.dataset.phase === "done") $("resultNotice").textContent = text;
    ui.warn.classList.add("show");
    clearTimeout(warnTimer);
    warnTimer = setTimeout(() => ui.warn.classList.remove("show"), ms);
  }

  // ===== 状態の表示 =====
  // 声の大きさは setInterval で測る（タブが裏にあると requestAnimationFrame は止まるため）
  const sessionAudio = createSessionAudio();
  let audioCtx, remoteAnalyser, levelBuf;
  let lastSpeakAt = 0, lastHearAt = 0;
  function level(an) {
    if (!an) return 0;
    if (!levelBuf || levelBuf.length !== an.fftSize) levelBuf = new Float32Array(an.fftSize);
    an.getFloatTimeDomainData(levelBuf);
    let sum = 0;
    for (const v of levelBuf) sum += v * v;
    return Math.sqrt(sum / levelBuf.length);
  }
  function setState(s, text) {
    if (ui.stateChip.dataset.s === s && ui.stateChip.textContent === text) return;
    ui.stateChip.dataset.s = s;
    ui.stateChip.textContent = text;
    ui.miniState.textContent = text;
  }
  const silence = createSilenceMonitor($("inputWarning"));
  function tickLevels() {
    const now = Date.now();
    if (level(remoteAnalyser) > 0.02) lastSpeakAt = now;
    const input = !ready || mic.muted || mic.lost ? 0 : level(mic.analyser);
    silence(now,ready && !userEnding && !mic.muted && !mic.lost && !standbyPaused && !!mic.analyser &&
      !mic.switching && audioCtx?.state!=="suspended",input);
    $("inputLevel").value = Math.min(1, input * 6);
    if (input > 0.03) {
      lastHearAt = now;
      if (sharing.autoPaused && val("resumeOnSpeech")) void sharing.resumeVideo("speech");
    }
    // 期限切れの調べもの（イベントを取りこぼしたとき用）
    for (const [id, t] of delegations) if (now - t > 120_000) delegations.delete(id);
    const searching = ready && delegations.size > 0;
    ui.searching.classList.toggle("show", searching);
    ui.miniSearch.classList.toggle("hidden", !searching);
    if (!rtc.peer) setState("idle", "待っています");
    else if (!ready) setState("idle", "つないでいます…");
    else if (mic.lost) setState("idle", "マイクが外れています");
    else if (mic.muted) setState("idle", "マイクをミュート中");
    else if (standbyPaused) setState("standby", "待機中（話しかけると再開）");
    else if (delegations.size) setState("searching", "ヘルプを調べています");
    else if (now - lastSpeakAt < 400) setState("speaking", "コーチが話しています");
    else if (now - lastHearAt < 400) setState("listening", "聞いています");
    else if (quietMode) setState("idle", "静かにしています");
    else if (sharing.sending) setState("idle", "画面を見ています");
    else if (sharing.autoPaused) setState("idle", "画面が止まっているので送信を休止中");
    else setState("idle", "映像なし（声だけ）");
  }

  // ===== 静かにして =====
  const instructionError = "指示を送信できませんでした。接続を確認して、もう一度押してください。";
  function sendInstruction(content) {
    if (!instruct(content)) {
      showWarn(instructionError);
      return false;
    }
    if (ui.warn.textContent === instructionError) {
      clearTimeout(warnTimer);
      ui.warn.classList.remove("show");
      ui.warn.textContent = "";
    }
    return true;
  }
  function setQuiet(on, { silent = false } = {}) {
    if (!silent && (!ready || !sendInstruction(on
      ? "アプリからの合図：相手がボタンで「しばらく静かにして」と頼みました。いま話していたらすぐにやめ、相手が次に話しかけるまで、自分からは話しかけないでください。この合図には返事をしないでください。"
      : "アプリからの合図：相手がボタンで「また話しかけてもいい」と伝えました。これまでどおりの話しかけ方に戻ってかまいません。この合図そのものについては口に出さないでください。"))) return;
    quietMode = on;
    for (const b of [ui.quiet, ui.miniQuiet]) { b.classList.toggle("on", on); b.setAttribute("aria-pressed",String(on)); b.textContent = on ? "話してOK" : "静かにして"; }
    ui.quietBadge.classList.toggle("hidden", !on);
  }
  ui.quiet.onclick = ui.miniQuiet.onclick = () => { if (ready) setQuiet(!quietMode); };

  // ===== 次はどこ？ =====
  async function askNext() {
    if (!ready) return;
    const connection = rtc.peer;
    if (sharing.autoPaused) await sharing.resumeVideo("button");
    if (!ready || connection !== rtc.peer || userEnding) return;
    const f = val("focus").trim().slice(0, 200);
    const see = sharing.track
      ? "いまの画面を見て"
      : "いまは画面が見えていないので、まず画面を共有してもらうよう頼み、共有されたら";
    if (!sendInstruction(`アプリからの合図：相手がボタンで「次はどこを押せばいい？」と聞きました。${see}、${f ? `目的「${f}」に向けて、` : ""}次に押す場所を一つだけ、画面の位置と表示名で伝えてください。目的が分からなければ、何をしたいかを短く聞いてください。この合図そのものについては口に出さないでください。`)) return;
    if (quietMode) setQuiet(false, { silent: true });
    addNote("— 「次はどこ？」と聞きました —");
  }
  ui.next.onclick = ui.miniNext.onclick = () => void askNext();

  // ===== 画面を消さない =====
  const { keepAwake, releaseWakeLock } = createWakeLock(browser, {
    enabled: () => val("keepAwake"),
    inCall: () => ready && !userEnding,
    log
  });
  function checkAfterWake() {
    if (!ready || userEnding) return;
    sharing.checkAfterWake();
    mic.checkAfterWake();
    if (audioCtx?.state==="suspended" || audioCtx?.state==="interrupted") {
      const session=mic.stream;
      void audioCtx.resume().catch(()=>{
        if (ready && session===mic.stream) showWarn("音声を再開できません。マイクの接続とブラウザーの設定を確認してください。");
      });
    }
  }
  window.addEventListener("pageshow",checkAfterWake);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") { releaseWakeLock(); saveDrafts(currentSession); }
    if (document.visibilityState === "visible") checkAfterWake();
    if (document.visibilityState === "visible") void keepAwake();
  });

  // ===== 利用記録・上限・タイマー =====
  const daily = createDailyUsage(document,$);
  let limitsRequest, limitsVersion = 0, displayedVersion = 0;
  $("quotaRefresh").onclick = () => { void journal.flush(); return refreshLimits(); };
  async function refreshLimits() {
    limitsRequest?.abort();
    const version = ++limitsVersion;
    const seq = startSeq;
    const controller = new AbortController();
    limitsRequest = controller;
    $("quotaRefresh").disabled = true;
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const r = await appFetch("/api/limits", { signal: controller.signal });
      if (r.ok) {
        const limits = await r.json();
        if (!controller.signal.aborted && seq === startSeq) { showLimits(limits,version); return true; }
      }
    } catch { /* 表示だけなので無視 */ }
    finally {
      clearTimeout(timer);
      if (limitsRequest === controller) {
        limitsRequest = undefined;
        $("quotaRefresh").disabled = false;
      }
    }
    if (seq === startSeq && version === limitsVersion) showLimits(null,version);
    return false;
  }
  function showLimits(l, version = ++limitsVersion) {
    if (version < displayedVersion) return;
    displayedVersion = version;
    lastLimits=l;
    daily.render(l);
    if (!l || l.unavailable) return;
    refreshDayAt = l.resetInSeconds > 0 ? Date.now()+l.resetInSeconds*1000 : 0;
    if (!l.enabled) {
      dailyDeadline = 0;
      if (ready) setDeadline();
      return;
    }
    if (ready || !ui.stop.disabled) {
      if (l.day && quotaDay && quotaDay !== l.day) {
        dailyDeadline = 0;
        warned.delete("今日の上限120");
        warned.delete("今日の上限30");
      }
      if (l.maxMinutes === 0) dailyDeadline = 0;
      quotaDay = l?.day ?? quotaDay;
      if (l?.enabled && Number.isFinite(l.remainingSeconds)) {
        const until = Date.now() + Math.max(0, l.remainingSeconds) * 1000;
        dailyDeadline = dailyDeadline ? Math.min(dailyDeadline, until) : until;
      }
      if (ready) setDeadline();
    }
    daily.tick(ready || !ui.stop.disabled ? dailyDeadline : 0, Date.now());
  }
  function postUsage(extra = {}) {
    if (!sessionRid) return;
    const seq = startSeq;
    const version = ++limitsVersion;
    lastUsagePost = Date.now();
    countCost();
    journal.post({rid:sessionRid,seconds:usageSeconds,modes:meter.snapshot(usageSeconds),openaiSessionId,...extra}).then(result=>{
      if (!result) return;
      if (result.stored) void costs.refresh();
      if (seq !== startSeq) {
        if (extra.ended && result.stored) void refreshLimits();
        return;
      }
      if (result.limits) showLimits(result.limits,version);
      if (ready && !extra.ended && result.concurrent && !warned.has("concurrent")) {
        warned.add("concurrent");
        showWarn("同じ利用者の別の通話が続いている可能性があります。重複していないか確認してください。",15000);
      }
    });
  }
  function setDeadline() {
    deadline = 0; deadlineWhy = "";
    const t = Number(val("timer"));
    if (t > 0) { deadline = startedAt + t * 60_000; deadlineWhy = "タイマー"; }
    if (dailyDeadline && (!deadline || dailyDeadline < deadline)) {
      deadline = dailyDeadline;
      deadlineWhy = "今日の上限";
    }
  }
  // ===== 料金の目安 =====
  // 1 分あたりのドル。待機中、映像を送っているあいだ、声だけ。README の「料金について」と合わせる
  let meter = createModeMeter();
  let cost = 0, costAt = 0;
  function countCost() {
    if (!ready || !costAt) return;
    const now = Date.now();
    const mode = standbyPaused ? "standby" : sharing.sending ? "video" : "audio";
    // 裏のタブでは間隔があくので経過時間で足す。スリープしていた時間は足さない
    const passed = now - costAt;
    meter.add(passed,mode);
    if (passed > 0 && passed < 120_000) cost += passed / 60_000 * rates[mode]/100;
    costAt = now;
  }
  function showUsage({ final = false } = {}) {
    ui.meter.textContent = `利用時間${final ? "（確定）" : ""}：${earlierSeconds + usageSeconds} 秒`;
    $("cost").textContent = `・目安 約$${cost.toFixed(2)}`;
    $("liveDuration").textContent = "通話 " + duration(Math.max(0, Date.now() - startedAt));
    $("liveCost").textContent = `概算 $${cost.toFixed(2)}`;
    const estimate = $("quotaCost");
    estimate.hidden = false;
    const label = "今回の通話 約 $" + cost.toFixed(2) + "（検索・日記・履歴AIは別料金）";
    if (estimate.textContent !== label) estimate.textContent = label;
    showRecordingTime();
  }

  // ===== 使っていない会話をおえる（つけっぱなしで料金がかかり続けないように）=====
  // 数えるのは、あなたの発言・画面の変化・このページの操作。コーチの発言は数えない（コーチだけが話し続けることもあるため）
  const IDLE_NOTICE_MS = 60_000;
  let lastActiveAt = Date.now(), idleNoticeAt = 0;
  function markActive() {
    lastActiveAt = Date.now();
    if (!idleNoticeAt) return;
    idleNoticeAt = 0;
    ui.warn.classList.remove("show");
  }
  for (const type of ["click", "keydown"]) document.addEventListener(type, markActive, true);
  /** 会話をおえたら true */
  function checkIdle(now) {
    const limit = Number(val("idleEnd")) * 60_000;
    if (!limit) { idleNoticeAt = 0; return false; }
    const idle = now - lastActiveAt;
    if (!idleNoticeAt) {
      if (idle < limit - IDLE_NOTICE_MS) return false;
      idleNoticeAt = now;
      showWarn("しばらく声も画面の変化もありません。あと 1 分で会話をおえます。続けるときは、話しかけるか、このページをクリックしてください。", IDLE_NOTICE_MS);
      if (!quietMode) instruct("アプリからの合図：しばらく声も画面の変化もないので、あと 1 分で会話を自動でおえます。「まもなく会話をおえます。続けるときは話しかけてください」と、ひとことだけ伝えてください。");
      return false;
    }
    // パソコンのスリープなどで時計が飛んでも、知らせてから 1 分は待つ
    if (idle < limit || now - idleNoticeAt < IDLE_NOTICE_MS) return false;
    addNote("— 使われていないので、会話を自動でおえました —");
    endSession("しばらく使われていなかったので、会話をおえます。");
    return true;
  }
  let lastTick;
  function tick() {
    if (!ready) return;
    const now = Date.now();
    if (now-lastTick>10000) checkAfterWake();
    lastTick=now;
    if (refreshDayAt && now >= refreshDayAt) {
      refreshDayAt = 0;
      postUsage({started:true});
    }
    daily.tick(dailyDeadline,now);
    sharing.sampleQuality(now);
    countCost();
    showUsage();
    if (checkIdle(now)) return;
    if (reconnectTries && now - connectedAt > STABLE_MS) reconnectTries = 0;
    const elapsedMin = (now - startedAt) / 60_000;
    const warnAt = Number(val("warnAt"));
    if (warnAt && elapsedMin >= warnAt && !warned.has("warnAt")) {
      warned.add("warnAt");
      showWarn(`${warnAt} 分たちました。続けるあいだも料金がかかります。`);
    }
    if (deadline) {
      const left = Math.max(0, Math.round((deadline - now) / 1000));
      ui.timerChip.classList.remove("hidden");
      ui.timerChip.textContent = `${deadlineWhy} 残り ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
      const threshold = left <= 30 ? 30 : 120;
      const warning = deadlineWhy + threshold;
      if (left > 0 && left <= threshold && !warned.has(warning)) {
        warned.add(warning);
        const remaining = left >= 60 ? Math.floor(left/60)+"分"+(left%60 ? left%60+"秒" : "") : left+"秒";
        showWarn(deadlineWhy+"まで残り"+remaining+"です。時間になると通話を終了します。");
      }
      if (left <= 0) { endSession(`${deadlineWhy}になったので、会話をおえます。`); return; }
    }
    else ui.timerChip.classList.add("hidden");
    if (now - lastUsagePost > 30_000) postUsage({ started: true });
    textSaves.autoSave(now);
    void sharing.tickMotion();
  }

  // ===== 後片付け =====
  function cleanupConnection({ keepVideo = false } = {}) {
    limitsRequest?.abort();
    countCost();
    clearTimeout(closeTimeout);
    clearInterval(tickTimer);
    clearInterval(levelTimer);
    sharing.disconnect(keepVideo);
    sessionAudio.disconnect();
    mic.disconnect();
    rtc.close();
    ui.audio.srcObject = null;
    remoteAnalyser = undefined;
    releaseWakeLock();
    ready = false;
    syncCallControls();
    setRecUi();
    standbyPaused = false;
    delegations.clear();
    tickLevels();
    setQuiet(false, { silent: true });
    resetSpeakers();
    ui.timerChip.classList.add("hidden");
  }
  function cleanup() {
    restorePreview("normal", false);
    startSeq++;
    clearTimeout(reconnectTimer);
    accessRecovery.clear();
    reconnecting = false;
    cleanupConnection();
    recording.cancelIntent();
    // 接続失敗時は前回の記録を表示したままにし、保存や破棄を繰り返さない。
    if (currentSession && !currentSession.ended) {
      saveDrafts(currentSession);
      currentSession.ended = true;
      showDrafts(currentSession);
      if (currentSession.autoText) void saveTranscript("final");
      else unsaved.delete(currentSession);
    }
    ui.start.disabled = false;
    $("handoffPanel").inert=false;
    $("deviceTests").hidden=false;
    ui.stop.disabled = true;
    microphones.lock(false);
    ui.quiet.disabled = true;
    ui.rec.disabled = true;
    $("keepLocalRecording").disabled = !workOwner || !rescueAvailable || !window.showDirectoryPicker;
    rescueChoice.disabled = !storeEnabled || !rescueAvailable;
    for (const el of Object.values(S)) el.disabled = false;
    S.compactRecording.disabled = val("split") === "0";
    if (!storeEnabled) S.saveR2.disabled = true;
    if (!window.showDirectoryPicker) S.saveLocal.disabled = true;
    S.shareFirst.disabled = !navigator.mediaDevices?.getDisplayMedia;
    ui.pickFolder.disabled = !window.showDirectoryPicker;
    $("liveBar").hidden = true;
    ui.videoStatus.textContent = "";
    if (document.body.dataset.phase === "live" && currentSession) {
      currentSession.finalUsage = ui.meter.textContent;
      currentSession.elapsed = duration(Math.max(0, Date.now() - startedAt));
      currentSession.finalCost = cost;
      document.body.dataset.phase = "done";
      $("resultNotice").textContent = "";
      $("results").hidden = false;
      if (!document.querySelector("dialog[open]") && !document.activeElement?.matches("input,select,textarea")) $("records").focus({preventScroll:true});
      $("records").scrollIntoView({ block: "start" });
      updateSaveState();
    }
    sharing.setVideoButtons();
    refreshLimits();
  }

  // ===== 受信イベント =====
  async function onEvent(ev) {
    switch (ev.type) {
      case "session.started": {
        if (ready || userEnding || finalized) return;
        ready = true;
        diagnostics.ok("rtc");
        $("results").hidden = true;
        rtc.connected();
        lastTick = connectedAt = Date.now();
        openaiSessionId = ev.session?.id ?? openaiSessionId;
        // つなぎ直しでは、終了タイマーと記録を続きから数える
        if (!reconnecting) {
          startedAt = connectedAt; warned = new Set(); beginRecords();
          markActive();
          earlierSeconds = 0; cost = 0;
          if (saveProblem()) showWarn(saveProblem(), 15000);
        }
        costAt = connectedAt;
        showUsage();
        reconnecting = false;
        ui.stop.disabled = false;
        ui.quiet.disabled = false;
        ui.rec.disabled = false;
        document.body.dataset.phase = "live";
        $("liveBar").hidden = false;
        syncCallControls();
        setRecUi();
        updateSaveState();
        ui.status.textContent = val("standby")
          ? "つながりました（節約モード：話しかけるとコーチが起きます）。"
          : "音声でつながりました。声で質問してください。";
        addNote(`— 会話をはじめました（${openaiSessionId ?? ""}）—`);
        tickTimer = setInterval(tick, 1000);
        postUsage({ started: true });
        // 残り時間は /api/session の返事でも届いている。取り直しの返事を待って、共有や録画を遅らせない
        setDeadline();
        void refreshLimits();
        keepAwake();
        await sharing.connected();
        break;
      }
      case "session.input_transcript.delta":
        addDelta("you", ev.delta, ev.start_ms, ev.end_ms);
        break;
      case "session.output_transcript.delta":
        addDelta("ai", ev.delta, ev.start_ms, ev.end_ms);
        break;
      case "session.delegation.created": {
        const id = ev.delegation?.id ?? ev.delegation_id ?? ev.id ?? crypto.randomUUID();
        delegations.set(id, Date.now());
        addNote("— ヘルプを調べています… —");
        break;
      }
      case "response.event": {
        const t = ev.event?.type;
        if (["response.completed", "response.failed", "response.incomplete", "response.cancelled"].includes(t)) {
          if (ev.delegation_id && delegations.has(ev.delegation_id)) delegations.delete(ev.delegation_id);
          else if (delegations.size === 1) delegations.clear();
        }
        break;
      }
      case "session.paused":
        countCost();
        standbyPaused = true;
        addNote("— 待機中（話しかけると再開します） —");
        break;
      case "session.resumed":
        countCost();
        standbyPaused = false;
        break;
      case "session.usage.updated":
        if (!ready || finalized) return;
        usageSeconds = Math.max(usageSeconds,ev.usage?.seconds ?? 0);
        countCost();
        journal.save({rid:sessionRid,seconds:usageSeconds,modes:meter.snapshot(usageSeconds)});
        showUsage();
        break;
      case "session.closed":
        finalized = true;
        usageSeconds = Math.max(usageSeconds,ev.usage?.seconds ?? 0);
        countCost();
        showUsage({ final: true });
        ui.status.textContent = `会話をおえました（理由：${ev.reason ?? "不明"}）。作業日記をつくったり、文字起こしを保存したりできます。`;
        postUsage({ started: true, ended: true, reason: ev.reason ?? "closed" });
        addNote("— 会話をおえました —");
        cleanup();
        break;
      default:
        if (String(ev.type).includes("error")) {
          const code = ev.error?.code ?? ev.code;
          let msg = "会話の処理でエラーが発生しました。少し待ってからもう一度お試しください。";
          // 調べもの（裏のモデル）の設定が受け付けられなかったとき
          if (code === "responses_validation_failed" && val("searchPreset") !== "web") {
            msg += "（調べる先の絞り込みが受け付けられなかったかもしれません。設定の「分からないときに調べる先」を「Web 全体」にして試してください）";
          }
          ui.status.textContent = msg;
        }
    }
    if (loggedEvents.has(ev.type)) log(ev.type);
  }

  async function postSession(body, signal) {
    const res = await appFetch("/api/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
    const text = await res.text();
    let j = {};
    try { j = JSON.parse(text); } catch { /* そのまま */ }
    const access = (res.status === 401 && res.headers.get("X-Access-Login") === "required") ||
      (res.status === 403 && j.code === "OWNER_CHANGED");
    if (!res.ok) throw Object.assign(new Error(j.error || `HTTP ${res.status}`), { status: res.status, body: j, access });
    return j;
  }

  function syncCallControls() {
    $("bookmark").disabled = !ready || userEnding;
    mic.sync();
  }

  // ===== はじめる =====
  async function startSession({ reconnect = false } = {}) {
    if (!reconnect && val("searchPreset") === "custom" && !val("searchDomains").trim()) {
      $("coachSettings").open = true;
      S.searchDomains.focus();
      ui.status.textContent = "検索先のドメインを入力してください。";
      return;
    }
    $("handoffPanel").inert=true;
    cancelTests();
    $("deviceTests").hidden=true;
    const seq = ++startSeq;
    if (!reconnect) {
      mic.resetMute();
      ui.videoStatus.textContent = "";
      ui.warn.classList.remove("show");
    }
    ui.start.disabled = true;
    microphones.lock(true);
    ui.stop.disabled = false;   // つながる前でも、やめられるように
    updateGuide();
    lockSettings();
    $("keepLocalRecording").disabled = true;
    rescueChoice.disabled = true;
    ui.pickFolder.disabled = true;
    reconnecting = reconnect;
    finalized = false;
    userEnding = false;
    earlierSeconds = reconnect ? earlierSeconds + usageSeconds : 0;   // つなぎ直すと、利用時間は 0 から届く
    usageSeconds = 0;
    openaiSessionId = null;
    sessionRid = null;
    if (!reconnect) { lastRid = null; dailyDeadline = 0; quotaDay = undefined; }

    await sharing.prepare(reconnect, () => seq === startSeq);
    if (seq !== startSeq) return;

    ui.status.textContent = reconnect ? "つなぎ直しています…" : "つないでいます…";
    let connection;
    try {
      if (reconnect && currentSession?.owner) {
        await accessRecovery.checkOwner(currentSession.owner);
        if (seq !== startSeq) return;
        if (accessRecovery.expireIfDue()) return;
        // 再開ボタンの操作後も認証期限が切れることがあるため、接続要求でも本人を確認する。
        accessRecovery.clear();
        sharing.setVideoButtons();
        journal.resumeAfterLogin();
      }
      // 声の大きさを測るための AudioContext（状態の表示に使う）
      if (!audioCtx) audioCtx = new AudioContext();
      await audioCtx.resume().catch(() => {});

      if (seq !== startSeq) return;   // 待っているあいだに「おわる」が押された
      connection = rtc.open();
      tickLevels();
      levelTimer = setInterval(tickLevels, 150);
      const media = await microphones.acquire();
      void microphones.list();
      if (connection !== rtc.peer) { media.getTracks().forEach((t) => t.stop()); return; }
      mic.use(media);
      const offer = await rtc.offer(connection, media);
      if (!offer || connection !== rtc.peer) return;
      sharing.setTransceiver(offer.video, connection);
      mic.setSender(offer.micSender);
      const { sdp } = offer;

      const history = reconnect ? recordsForServer({ maxItems: 40, maxChars: 500 }) : undefined;
      const handoff = reconnect ? undefined : selectedHandoff();
      const result = await postSession(sessionBody(sdp, { owner:workOwner ?? "", history, handoff, previousRid: lastRid ?? undefined }), offer.signal);
      if (connection !== rtc.peer) return;
      sessionRid = lastRid = result.rid;
      meter = createModeMeter(result.daySeconds);
      openaiSessionId = result.session?.id ?? null;
      if (result.limits) showLimits(result.limits);
      log("session created");
      await connection.setRemoteDescription({ type: "answer", sdp: result.transport.sdp });
    } catch (e) {
      if (seq !== startSeq || (connection && connection !== rtc.peer)) return;
      if (reconnect && currentSession?.owner && (e?.access || accessRecovery.waiting)) {
        accessRecovery.wait(e?.access ? e.message : "確認できませんでした。通信を確認して再試行してください。");
        return;
      }
      // 通信や OpenAI 側の一時的な失敗なら、もう一度つなぎ直す。認証エラー・上限・マイクの許可などは、繰り返しても同じなのでやめる
      const permanent = e?.body?.code === "UPSTREAM_TIMEOUT" || (e?.status >= 400 && e.status < 500) || e?.name === "NotAllowedError" || e?.name === "NotFoundError" || e?.name === "OverconstrainedError";
      if (reconnect && !permanent && canReconnect()) { log("reconnect failed"); scheduleReconnect(); return; }
      ui.status.textContent = startErrorText(e);
      if (e?.body?.limits) showLimits(e.body.limits);
      cleanup();
    }
  }
  ui.start.onclick = () => { reconnectTries = 0; startSession(); };

  // ===== 切れたとき =====
  const canReconnect = () => val("autoReconnect") && reconnectTries < MAX_RECONNECT;
  function scheduleReconnect() {
    cleanupConnection({ keepVideo: true });
    reconnecting = true;
    reconnectTries++;
    sharing.setVideoButtons();
    addNote(`— 切れました。つなぎ直します（${reconnectTries}/${MAX_RECONNECT}） —`);
    ui.status.textContent = "切れたので、つなぎ直しています…（やめるときは「おわる」）";
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => startSession({ reconnect: true }), 1500 * reconnectTries);
  }
  // サーバーの返事や session.started が来ないまま、時間がたったとき
  function onConnectTimeout(connection) {
    if (connection !== rtc.peer || ready) return;
    log("connect timeout");
    diagnostics.fail("rtc",{status:408});
    send({ type: "session.close" });   // データチャネルが開いていれば、相手側も閉じる
    postUsage({ ended: true, reason: "start_timeout" });
    if (reconnecting && canReconnect()) { scheduleReconnect(); return; }
    ui.status.textContent = "時間内につながりませんでした。通信を確かめて、もう一度「はじめる」を押してください。";
    cleanup();
  }
  function onConnectionLost() {
    if (finalized || userEnding || !rtc.peer) return;
    const wasReady = ready;
    diagnostics.fail("rtc",{code:"disconnected"});
    postUsage({ started: wasReady, ended: true, reason: "connection_lost_client" });
    if ((wasReady || reconnecting) && canReconnect()) { scheduleReconnect(); return; }
    ui.status.textContent = "切れました（最終の利用時間は未確定）。";
    addNote("— 切れました —");
    cleanup();
  }

  // ===== おわる =====
  function endSession(message = "終了処理をしています…") {
    if (!ready || userEnding) return;
    userEnding = true;
    syncCallControls();
    setRecUi();
    ui.stop.disabled = true;
    S.autoRec.disabled = true;
    clearInterval(tickTimer);
    recording.cancelIntent();
    void sharing.stopVideo({ silent: true });
    ui.status.textContent = message;
    if (!send({ type: "session.close" })) {
      ui.status.textContent = "終了通知を送れなかったため、この端末で通話を終了しました。";
      postUsage({ started:true, ended:true, reason:"close_send_failed" });
      cleanup();
      return;
    }
    closeTimeout = setTimeout(() => {
      ui.status.textContent = "終了の確認（session.closed）が来ませんでした。";
      postUsage({ started: true, ended: true, reason: "close_timeout" });
      cleanup();
    }, 15_000);
  }
  ui.stop.onclick = () => {
    if (ready) { endSession(); return; }
    if (reconnecting) addNote("— つなぎ直すのをやめて、会話をおえました —");
    ui.status.textContent = reconnecting ? "つなぎ直すのをやめて、会話をおえました。" : "つなぐのをやめました。";
    send({ type: "session.close" });
    postUsage({ ended: true, reason: "start_cancelled" });
    cleanup();
  };

  // 自動再生が止められたとき、ページのどこかをクリックすると声が出るようにする
  document.addEventListener("click", () => { if (ui.audio.srcObject && ui.audio.paused) ui.audio.play().catch(() => {}); });

  // ===== 記録を自分の保存先に残す =====
  // 保存先：このパソコンの選んだフォルダ（File System Access API）と、自分の R2（Worker の STORE バインディング）。
  // どちらも使わないときは、ダウンロードで受け取る。会話ごとに日時とUUIDのフォルダを作る。
  let currentSession = null;
  const getSession = () => currentSession;
  const pad2 = (n) => String(n).padStart(2, "0");
  const folderStamp = (d) => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  function duration(ms) {
    const seconds = Math.floor(ms / 1000);
    return pad2(Math.floor(seconds / 60)) + ":" + pad2(seconds % 60);
  }
  $("again").onclick = () => {
    document.body.dataset.phase = "idle";
    updateGuide();
    $("results").hidden = true;
    ui.status.textContent = "準備ができたら「はじめる」を押してください。";
    ui.start.focus();
    $("stageWrap").scrollIntoView({ block: "start" });
  };

  // 接続確認（開発者向け）
  ui.checkBtn.onclick = async () => {
    if (ui.checkBtn.disabled) return;
    ui.checkBtn.disabled = true;
    ui.checkOut.textContent = "確かめています…";
    try {
      const r = await appFetch("/api/check", { signal: AbortSignal.timeout(15_000) });
      const result = await r.json();
      if (val("devMode")) ui.checkOut.textContent = JSON.stringify(result, null, 2);
    } catch { if (val("devMode")) ui.checkOut.textContent = "接続を確認できません。通信とログイン状態を確認してください。"; }
    finally { ui.checkBtn.disabled = false; }
  };

  // ページを閉じるときは、OpenAI に会話の終わりを伝えて、利用記録を送る（閉じる途中なので、届かないこともある）
  window.addEventListener("pagehide", () => { send({ type: "session.close" }); if (ready) postUsage({ started: true, ended: true, reason: "page_closed" }); });

  const storage = createFileStorage(browser, {
    $, ui, S, val, getSession, isStoreEnabled: () => storeEnabled, saveSettings, log
  });
  const { download, downloadText, showSaveHint, saveProblem, restoreFolder, getSessionDir } = storage;
  const diagnostics = createDiagnostics({
    document,navigator,fetch,download,
    snapshotPrefix:()=>currentSession?.storePrefix || storePrefix,
    snapshot:()=>({
      call:reconnecting ? "再接続中" : ready ? "通話中" : "通話なし",
      waiting:[...transfers].filter(t=>t.wake).length,
      transfers:transfers.size, errors:errors.size, reconnectAttempts:reconnectTries,
      video:sharing.qualitySnapshot(Date.now()), videoWait:sharing.qualityWait,
      composition:sharing.compositionSnapshot(),
      unsaved:unsaved.size, waitingBytes:totals().remote
    })
  });
  const saveState = createSaveState(browser, {
    $, miniSave, getSession, duration, diagnostics, consumeRecovery: () => network.consumeRecovery()
  });
  const { unsaved, errors, totals, queueMiB, updateSaveState, trackSave, reportSave } = saveState;
  const network =
    createNetwork(browser, {
      $, diagnostics, download, downloadText, loadConfig, log, queueMiB, refreshLimits,
      showWarn, unsaved, updateSaveState, isReady: () => ready, isConfigured: () => configured,
      temporaryRetryMs
    });
  const { appFetch, storeFetch, reasonFor, transfers } = network;
  const costs = createCosts(browser,$,appFetch,download,showWarn);
  const journal = createUsageJournal(browser,appFetch,message=>{
    $("usageNotice").textContent=message;
  },()=>{ void costs.refresh(); return refreshLimits(); });
  const rtc = createRtc(browser, {
    log, onEvent, onConnectionLost, onConnectTimeout, isFinalized: () => finalized,
    onAudio(track) {
      const stream = new MediaStream([track]);
      ui.audio.srcObject = stream;
      ui.audio.play().catch(() => { ui.status.textContent = "声が出ないときは、ページのどこかをクリックしてください。"; });
      remoteAnalyser = sessionAudio.replace(audioCtx, "remote", stream);
    }
  });
  const { send } = rtc;
  const transcript = createTranscript(browser, {
    ui, fmtTime, pad2, getSession,
    onSpoken(session) {
      scheduleDrafts(session);
      if (session.autoText) { unsaved.add(session); updateSaveState(); }
    },
    onSpeech() {
      markActive();
      if (quietMode) {
        setQuiet(false, { silent: true });   // 話しかけたら静かにモードは終わり
        addNote("— 話しかけたので、静かにモードを終えました —");
      }
      // 話しかけたら、止めていた映像を再開する（声の大きさで間に合わなかったとき用）
      if (sharing.autoPaused && val("resumeOnSpeech")) void sharing.resumeVideo("speech");
    }
  });
  const { addDelta, addNote, resetSpeakers, recordsForServer, transcriptMarkdown, buildVtt, vttTime } = transcript;
  const accessRecovery = createAccessRecovery(browser, {
    $, ui, fmtTime, appFetch, addNote,
    releaseInputs() {
      restorePreview("normal", false);
      cleanupConnection();
      sharing.setVideoButtons();
    },
    onResume: () => void startSession({reconnect:true}),
    onExpire: cleanup
  });
  const mic = createCallMicrophone(browser, {
    $, ui, miniMute, rtc, sessionAudio, log, addNote, showWarn, instruct,
    call: {
      get ready() { return ready; },
      get userEnding() { return userEnding; },
      get audioCtx() { return audioCtx; }
    }
  });
  const microphones = mic.picker;
  $("bookmark").onclick=()=>{
    if (!ready || userEnding || !currentSession) return;
    resetSpeakers();
    const number=$("bookmarks").childElementCount+1;
    addNote("★ 目印 "+number);
    const {at,el}=transcript.records.at(-1);
    el.classList.add("marked");
    const jump=document.createElement("button");
    jump.textContent="★ "+number+"　"+fmtTime(at);
    jump.onclick=()=>{
      el.tabIndex=-1;
      el.focus({preventScroll:true});
      el.scrollIntoView({block:"center"});
    };
    $("bookmarks").append(jump);
    $("bookmarkNotice").textContent="目印 "+number+" を付けました。";
    currentSession.spoken=currentSession.version;
    ui.saveText.disabled=false;
    scheduleDrafts(currentSession);
    if (currentSession.autoText) { unsaved.add(currentSession); updateSaveState(); }
    markActive();
  };
  const pendingFiles = createPending(browser, {
    $, ui, appFetch, buildVtt, diagnostics, download, errors, fmtTime, folderStamp,
    log, reasonFor, reportSave, resendText:network.resendText, trackSave, transcriptMarkdown, unsaved,
    updateSaveState, uploadRecording: (...args) => recording.uploadRecording(...args), vttTime,
    // 非同期処理からも会話や録画の切り替えを確認できるよう、現在値を渡す。
    state: {
      get currentSession() { return currentSession; },
      get recording() { return recording.current; },
      get storeEnabled() { return storeEnabled; },
      get owner() { return workOwner; },
      get storePrefix() { return storePrefix; }
    }
  });
  const {
    noteSaved, rescueChoice, rescueAvailable, connectPendingTabs,
    listPending, saveDrafts, scheduleDrafts, showDrafts
  } = pendingFiles;
  const textSaves = createTextSaves(browser, {
    ui, S, val, getSession, transcript, storage, saveState, network, pendingFiles,
    diagnostics, log, showWarn
  });
  const { saveTranscript, saveTextFile, clearPending, retryText } = textSaves;
  const diary = createDiary(browser, {
    getLimits:()=>lastLimits,
    ui, getSession, transcript, appFetch, saveTextFile, noteSaved, trackSave, showWarn, refreshLimits
  });
  const approvedSurfaces = new WeakMap();
  const recording = createRecording(browser, {
    $, ui, S, val, miniPause, miniRec, miniTime, approvedSurfaces, sessionAudio,
    transcript, pendingFiles, network, diagnostics, log, pad2, duration, showWarn,
    saveSettings, showSaveHint, getSessionDir, clearPending, download, downloadText,
    retryText, saveTextFile, reportSave, totals, unsaved, updateSaveState,
    state: {
      get currentSession() { return currentSession; },
      get audioCtx() { return audioCtx; },
      get videoTrack() { return sharing.track; },
      get ready() { return ready; },
      get userEnding() { return userEnding; },
      get reconnecting() { return reconnecting; }
    }
  });
  const { setRecUi, showRecordingTime } = recording;
  const sharing = createVideoShare(browser, {
    $, ui, S, val, recording, approvedSurfaces, updateGuide, log,
    onVideoSample: diagnostics.videoSample,
    addNote, tellModel, showWarn, countCost, markActive,
    session: {
      get ready() { return ready; },
      get userEnding() { return userEnding; },
      get reconnecting() { return reconnecting; }
    }
  });
  const cancelTests=createDeviceTests(browser,$,microphones,sharing,level);
  setupMiniWindow(browser, { ui, markActive });

  let healthTimer;
  function syncHealthTimer() {
    clearInterval(healthTimer);
    if ($("health").open && document.visibilityState === "visible") {
      diagnostics.refresh();
      healthTimer = setInterval(diagnostics.refresh, 1000);
    }
  }
  $("health").addEventListener("toggle", syncHealthTimer);
  document.addEventListener("visibilitychange", syncHealthTimer);
  loadConfig();

  return { pauseVideo: sharing.pauseVideo };
}
