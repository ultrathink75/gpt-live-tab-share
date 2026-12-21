export function createAccessRecovery({Date,setTimeout}, {
  $, ui, fmtTime, appFetch, addNote, releaseInputs, onResume, onExpire
}) {
  // Access の待機中は入力機器を解放し、明示的な操作があるまで再取得しない。
  let accessProbe, accessTimer, accessUntil = 0;
  const accessPanel = $("accessRecovery"), resumeAccess = $("resumeAccess");
  function clearAccessWait() {
    accessProbe?.abort();
    accessProbe = undefined;
    clearTimeout(accessTimer);
    accessUntil = 0;
    accessPanel.hidden = true;
    resumeAccess.disabled = false;
  }
  function expireAccessWait() {
    if (!accessUntil) return;
    ui.status.textContent = "ログインの待ち時間が過ぎたため、会話を終了しました。";
    addNote("— 再ログインの待ち時間が過ぎ、会話を終了しました —");
    onExpire();
  }
  function waitForAccess(message) {
    releaseInputs();
    if (!accessUntil) {
      accessUntil = Date.now() + 180_000;
      accessTimer = setTimeout(expireAccessWait, 180_000);
      addNote("— 再ログイン待ち。マイクと映像を停止しました —");
    }
    accessPanel.hidden = false;
    ui.videoStatus.textContent = "";
    $("liveSource").textContent = "再ログイン待ち";
    resumeAccess.disabled = false;
    ui.status.textContent = "再ログイン待ち（終了するには「おわる」）";
    $("accessMessage").textContent = message + "　" + fmtTime(new Date(accessUntil)) + " までに再開してください。";
  }
  async function checkOwner(owner) {
    const controller = accessProbe = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await appFetch("/api/config", {cache:"no-store",signal:controller.signal}, {probe:true});
      if (res.status === 401 && res.headers.get("X-Access-Login") === "required")
        throw Object.assign(new Error("ログインが必要です。"), {access:true});
      if (!res.ok) throw new Error("ログインを確認できませんでした。");
      const cfg = await res.json();
      if (!owner || cfg?.userId !== owner)
        throw Object.assign(new Error("元の利用者でログインしてください。"), {access:true});
    } finally {
      clearTimeout(timer);
      if (accessProbe === controller) accessProbe = undefined;
    }
  }
  resumeAccess.onclick = () => {
    if (!accessUntil || resumeAccess.disabled) return;
    if (expireIfDue()) return;
    resumeAccess.disabled = true;
    $("accessMessage").textContent = "ログインを確認しています…";
    onResume();
  };

  function expireIfDue() {
    if (!accessUntil || Date.now() < accessUntil) return false;
    expireAccessWait();
    return true;
  }
  return {
    get waiting() { return !!accessUntil; },
    checkOwner, expireIfDue, wait:waitForAccess, clear:clearAccessWait
  };
}
