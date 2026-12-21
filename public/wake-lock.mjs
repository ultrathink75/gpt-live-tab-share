// 待機中の要求が通話終了後に成功しても、次の通話のロックと混ぜずに解放する。
export function createWakeLock({document,navigator}, {enabled,inCall,log}) {
  let wakeLock = null, wakeRequest = null;
  function releaseWakeLock() {
    wakeRequest = null;
    const previous = wakeLock;
    wakeLock = null;
    previous?.release().catch(() => {});
  }
  async function keepAwake() {
    if (wakeLock || wakeRequest || !enabled() || !inCall() ||
        !navigator.wakeLock || document.visibilityState !== "visible") return;
    const request = wakeRequest = {};
    try {
      const lock = await navigator.wakeLock.request("screen");
      if (wakeRequest !== request || !inCall() || document.visibilityState !== "visible") {
        await lock.release();
        return;
      }
      if (lock.released) return;
      wakeLock = lock;
      lock.addEventListener("release", () => {
        if (wakeLock === lock) wakeLock = null;
      }, {once:true});
    } catch { log("wakeLock"); }
    finally { if (wakeRequest === request) wakeRequest = null; }
  }
  return { keepAwake, releaseWakeLock };
}
