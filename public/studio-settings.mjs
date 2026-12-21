// 設定の読み書きと接続時の入力値をまとめる。通話や機器の状態は保持しない。
export function createStudioSettings(browser, { $, ui, isReady, folderRemembered, showSaveHint }) {
  const { document, window, Date } = browser;
  const S = Object.fromEntries([...document.querySelectorAll("[data-setting]")].map((el) => [el.id, el]));
  const val = (id) => (S[id].type === "checkbox" ? S[id].checked : S[id].value);
  // 会話の途中でも変えられる設定（それ以外は、はじめるときに決まる）
  const LIVE = new Set(["captionSize", "captionPos", "devMode", "keepAwake", "autoVideoOff", "resumeOnSpeech", "quality", "adaptiveQuality", "warnAt", "timer", "idleEnd", "autoReconnect", "focus", "autoRec", "autoText"]);

  // ===== 設定を覚える =====
  const STORE_KEY = "tabCoachSettings.v1";
  function saveSettings() {
    const o = {};
    for (const [id, el] of Object.entries(S)) o[id] = el.type === "checkbox" ? el.checked : el.value;
    // 新しい保存先を記憶できるまで、次回起動時に古いフォルダへの保存を有効にしない。
    if (!folderRemembered()) o.saveLocal = false;
    try { browser.localStorage.setItem(STORE_KEY, JSON.stringify(o)); } catch { /* 保存できなくても動く */ }
  }
  function loadSettings() {
    let o = {};
    try { o = JSON.parse(browser.localStorage.getItem(STORE_KEY) ?? "{}"); } catch { o = {}; }
    if (!o || typeof o !== "object" || Array.isArray(o)) return;
    for (const [id, el] of Object.entries(S)) {
      if (!Object.hasOwn(o,id)) continue;
      if (typeof o[id] !== (el.type === "checkbox" ? "boolean" : "string")) continue;
      if (el.type === "checkbox") el.checked = !!o[id];
      else if (el.tagName !== "SELECT" || [...el.options].some((op) => op.value === String(o[id]))) el.value = String(o[id]);
    }
  }
  for (const el of Object.values(S)) el.addEventListener("change", () => { saveSettings(); applyView(); });
  S.focus.addEventListener("input", saveSettings);

  function lockSettings() {
    for (const [id, el] of Object.entries(S)) el.disabled = !LIVE.has(id);
  }

  $("openStorage").onclick = $("chooseStorage").onclick = () => {
    const storage = $("storageSettings");
    storage.open = true;
    storage.querySelector("summary").focus();
    storage.scrollIntoView({ block: "nearest" });
  };
  // 開始前のスイッチも、設定欄と同じ change イベントで保存・表示を更新する。
  const shortcuts = ["shareFirst","autoRec"];
  for (const id of shortcuts) $("quick-"+id).onclick = () => {
    if (ui.stop.disabled && !S[id].disabled) S[id].click();
  };
  function updateGuide() {
    for (const id of shortcuts) {
      const button = $("quick-"+id);
      button.disabled = S[id].disabled;
      button.setAttribute("aria-checked",String(val(id)));
    }
    const active = !ui.stop.disabled;
    const target = "タブ・ウィンドウ・画面全体";
    $("startSource").textContent = val("shareFirst") ? "開始時に選択" : "音声のみ";
    $("startRecording").textContent = val("autoRec") ? "共有時オン" : "オフ";
    $("welcome").textContent = active ? "映像は共有されていません" : val("shareFirst") ? "画面を共有して、声で相談" : "声でコーチに相談";
    $("guide").textContent = active ? (isReady() ? "" : "接続後に") + "「画面を共有」から" + target + "を選べます。" : val("shareFirst")
      ? "「はじめる」を押して、" + target + "から選び、マイクを許可してください。"
      : "「はじめる」を押してマイクを許可してください。画面はあとから共有できます。";
  }
  function applyView() {
    S.compactRecording.disabled = S.split.disabled || val("split") === "0";
    updateGuide();
    showSaveHint();
    ui.domainsRow.classList.toggle("hidden", val("searchPreset") !== "custom");
    ui.caption.classList.remove("size-s", "size-m", "size-l", "pos-top", "pos-bottom");
    ui.caption.classList.add("size-" + val("captionSize"), "pos-" + val("captionPos"));
    ui.logBox.classList.toggle("hidden", !val("devMode"));
    if (!val("devMode")) ui.log.textContent = ui.checkOut.textContent = "";
  }

  let handoffOwner;
  function clearHandoff() {
    $("handoffPanel").hidden=true;
    $("handoffText").value="";
    $("useHandoff").checked=false;
    handoffOwner=undefined;
  }
  $("dropHandoff").onclick=clearHandoff;
  function receiveHandoff(cfg) {
    try {
      const key="coach-handoff-v1";
      const raw=window.sessionStorage.getItem(key);
      if (!raw) return;
      window.sessionStorage.removeItem(key);
      const data=JSON.parse(raw);
      if (!cfg.userId || data.owner!==cfg.userId || !(data.expires>Date.now()) ||
          typeof data.text!=="string" || !data.text.trim()) return;
      handoffOwner=cfg.userId;
      $("handoffText").value=data.text.slice(0,1500);
      $("useHandoff").checked=false;
      $("handoffPanel").hidden=false;
    } catch { /* タブ内の一時保存を使えない場合 */ }
  }
  function selectedHandoff() {
    if (!handoffOwner || !$("useHandoff").checked) return;
    const text = $("handoffText").value.trim();
    if (text) return {owner:handoffOwner,text};
  }

  function sessionBody(sdp, extra = {}) {
    return {
      sdp,
      voice: val("voice"),
      speech_eagerness: val("eagerness"),
      talk: val("talk"),
      level: val("level"),
      focus: val("focus"),
      site: val("site"),
      os: val("os"),
      searchPreset: val("searchPreset"),
      searchDomains: val("searchDomains"),
      standby: { on: val("standby"), idle: Number(val("standbyIdle")) },
      ...extra,
    };
  }

  return {
    S, val, lockSettings, saveSettings, loadSettings, applyView, updateGuide,
    sessionBody, receiveHandoff, clearHandoff, selectedHandoff
  };
}
