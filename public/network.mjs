import {manualTransfers} from "./resend.mjs";
export function createNetwork(browser, {
  $, diagnostics, download, downloadText, loadConfig, log, queueMiB, refreshLimits,
  showWarn, unsaved, updateSaveState, isReady, isConfigured, temporaryRetryMs = 120_000
}) {
  const { window, document, navigator, Date, Blob, setTimeout, setInterval } = browser;

  // ===== サーバーとの通信 =====
  // Access のログインが切れると、別ドメインのログイン画面へ送られて fetch が失敗し、通信切れと区別できない。どちらも同じ案内にする
  const NET_MESSAGE = "サーバーにつながりません。通信が不安定か、Cloudflare Access のログインが切れた可能性があります。";
  const GIVE_UP_MS = 10 * 60_000;   // 録画や会話がおわったあと、通信が戻るのを待つ時間
  const TEMP_GIVE_UP_MS = temporaryRetryMs;   // サーバーや R2 の一時エラー（e.temporary）が続いたとき、送り直しをあきらめるまでの時間
  let netTrouble = false;
  const LOGIN_MESSAGE = "ログインを確認できません。元の利用者で Cloudflare Access にログインし直してください。";
  const netWaiters = new Set();
  function setNetTrouble(on, login = false) {
    if (on) {
      $("netText").textContent = (navigator.onLine === false ? "インターネットにつながっていません。" : login ? LOGIN_MESSAGE : NET_MESSAGE) +
        "つながると自動で続けます。ログインが切れているときは「ログインを確認」を開いてください。" +
        ([...unsaved].some((x) => x.r2 && !x.r2.failed) ? "録画はこの端末に残してあり、戻りしだい送ります。このページは閉じないでください。" : "");
      if (!netTrouble && isReady()) showWarn(NET_MESSAGE, 15000);
    }
    const recovered = netTrouble && !on;
    netTrouble = on;
    $("netAlert").classList.toggle("hidden", !on);
    if (recovered) wakeNetwork();
  }
  async function appFetch(path, init, { probe = false } = {}) {
    const stage = !probe && !path.startsWith("/api/store/") ? path.slice(5).split("?")[0] : null;
    let res;
    try {
      // API は JSON を返す。認証画面への転送先に POST 本文を引き継がない。
      res = await browser.fetch(path, { ...init, redirect: "manual" });
      init?.signal?.throwIfAborted();
    }
    catch (e) {
      // 終了した接続や更新前の上限照会は、新しい接続の状態を変更しない。
      if (init?.signal?.aborted && ["session", "limits"].includes(stage)) throw e;
      if (stage) diagnostics.fail(stage,e);
      if (!(e instanceof TypeError)) throw e;   // 時間切れなど
      log("fetch failed");
      setNetTrouble(true);
      throw Object.assign(new Error(NET_MESSAGE), { network: true });
    }
    // OpenAI 側の認証エラーも 401 で届くので、Worker が付ける印で Access のログイン切れだけを見分ける
    // 設定だけ取得できても、送信先が復旧したとは限らない。ほかの待機中の送信を起こさない。
    if (res.type === "opaqueredirect" || [301,302,303,307,308].includes(res.status) ||
        (res.ok && /^text\/html\b/i.test(res.headers.get("Content-Type") || ""))) {
      res = Response.json({error:LOGIN_MESSAGE}, {status:401,headers:{"X-Access-Login":"required"}});
    }
    const loginRequired = res.status === 401 && res.headers.get("X-Access-Login") === "required";
    if (stage) {
      if (!res.ok) diagnostics.fail(stage,{status:res.status,access:loginRequired});
      else diagnostics.ok(stage);
    }
    if (!probe || loginRequired) setNetTrouble(loginRequired,loginRequired);
    return res;
  }
  // ファイルごとに待機と中断を管理し、同じ送信を二重に走らせない。
  const transfers = new Set();
  let transferTimer;
  let recoveryPending = false;
  function transfer(session, name, recording = null, text = null) {
    const job = { session, name, recording, text, retries: 0, next: 0, reason: "", cancelled: false };
    const textSize = recording ? 0 : new Blob([text]).size;
    const row = document.createElement("li");
    const info = document.createElement("span");
    const actions = document.createElement("div");
    row.append(info, actions);
    function action(label, fn) {
      const b = document.createElement("button");
      b.textContent = label;
      b.onclick = fn;
      actions.append(b);
      return b;
    }
    const retry = action("今すぐ再試行", () => job.wake?.());
    function receive(cancel) {
      if (recording) {
        if (!recording.closed || !recording.bytes || !recording.backup) return;
        const blob = new Blob(recording.backup, {type: recording.mimeType || recording.mr?.mimeType || "video/" + recording.ext});
        download(blob, session.name + "-" + name);
        recording.received = true;
      } else {
        downloadText(session, name, text);
        job.received = true;
      }
      session.results.set(name + " / 端末", "ダウンロード開始");
      if (cancel) {
        job.cancelled = true;
        job.abort?.();
        job.wake?.();
      }
      job.render();
      updateSaveState();
    }
    const copy = action("今すぐダウンロード", () => receive(false));
    const stop = action("R2送信を中止してダウンロード", () => receive(true));
    job.render = () => {
      const waiting = !!job.wake;
      const seconds = Math.max(0, Math.ceil((job.next - Date.now()) / 1000));
      const size = recording ? recording.bytes : textSize;
      const progress = recording ? `送信済み ${queueMiB(recording.sent || 0)} / ${queueMiB(size)} MiB` : `${size} B`;
      const state = job.cancelled ? "中止中" : waiting ? `${job.reason} ・ 次の試行まで ${seconds} 秒` :
        recording && !recording.closed && !recording.inFlight ? "録画中" : "送信中";
      const message = `${session.name.slice(0,15)} / ${name} ・ ${progress} ・ 再試行 ${job.retries} 回 ・ ${state}` + (job.staged ? " ・ " + job.staged : "");
      if (info.textContent !== message) info.textContent = message;
      retry.hidden = !waiting || job.cancelled;
      copy.hidden = stop.hidden = job.cancelled || !!recording && (!recording.closed || !recording.bytes || !recording.backup);
      stop.hidden ||= !waiting;
    };
    job.finish = () => {
      if (!transfers.delete(job)) return;
      if (!transfers.size) clearInterval(transferTimer);
      row.remove();
      $("transferBox").hidden = !transfers.size;
    };
    if (!transfers.size) transferTimer = setInterval(() => {
      for (const active of transfers) active.render();
    }, 1000);
    transfers.add(job);
    $("transferBox").hidden = false;
    $("transferList").append(row);
    job.render();
    return job;
  }
  function reasonFor(e) {
    if (e.status === 409) return e.message;
    if (e.status === 401) return "元の利用者でログインしてください";
    if (e.status === 429) return "リクエストが集中しています";
    if (e.status === 413) return "ファイルの容量が上限を超えています";
    if (e.status === 403) return "保存先の利用権限を確認してください";
    if (e.status === 408 || e.name === "AbortError") return "応答がタイムアウトしました";
    if (e.network) return navigator.onLine === false ? "オフライン" : "通信・ログインを確認してください";
    return e.temporary ? "R2 またはサーバーの一時障害" : e.message;
  }
  function waitForNetwork(ms, transfer, network) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        netWaiters.delete(done);
        transfer.wake = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      if (network) netWaiters.add(done);
      transfer.wake = done;
      transfer.next = Date.now() + ms;
      transfer.render();
    });
  }
  function wakeNetwork() { for (const done of [...netWaiters]) done(); }
  for (const type of ["online", "focus"]) window.addEventListener(type, () => {
    if (!isConfigured()) { void loadConfig(); return; }
    if (netTrouble || netWaiters.size) { wakeNetwork(); void refreshLimits(); }
  });
  async function whenOnline(job, { since, stop = () => false, transfer }) {
    let troubleAt = 0;
    for (let n = 0; ; n++) {
      if (transfer.cancelled || stop()) throw new Error("送信を中止しました。");
      try {
        if (n) transfer.retries++;
        transfer.render();
        const result = await job();
        if (n && ![...transfers].some(t => t.wake))
          $("recoveryStatus").textContent = "通信が復旧しました。送信を再開しました。";
        return result;
      } catch (e) {
        if (transfer.cancelled || stop() || !(e.network || e.temporary)) throw e;
        troubleAt = e.network ? 0 : troubleAt || Date.now();
        const until = e.network ? since() + GIVE_UP_MS : troubleAt + TEMP_GIVE_UP_MS;
        if (Date.now() >= until) throw e;
        // 確認中の一時障害で再確認の必要性を失わない。照合成功時だけ解除する。
        if (e.network) transfer.recheck = true;
        transfer.reason = reasonFor(e);
        recoveryPending = true;
        $("recoveryStatus").textContent = "保存を再試行しています。ページを閉じずにお待ちください。";
        await waitForNetwork(Math.min(15000, 1000 * 2 ** n, until - Date.now()), transfer, e.network);
      }
    }
  }
  const STORE_TIMEOUT_MS = 60_000;   // 返事が来ないまま待ち続けない
  function storeError(status, message, code) {
    return Object.assign(new Error(message), {
      status, code, access: status === 401, network: status === 401,
      temporary: status >= 500 || status === 408 || status === 429
    });
  }
  async function storeFetch(session, action, name, init, extra = "", timeoutMs = STORE_TIMEOUT_MS) {
    try {
      const result = await storeRequest(session,action,name,init,extra,timeoutMs);
      if (action === "put" || action === "mpu-abort") diagnostics.ok(action,session,name);
      return result;
    } catch (error) {
      if (![...transfers].some(t=>t.session===session && t.name===name && t.cancelled))
        diagnostics.fail(action,error,session,name);
      throw error;
    }
  }
  async function storeRequest(session, action, name, init, extra, timeoutMs) {
    const task = [...transfers].find(t => t.session === session && t.name === name);
    if (task?.cancelled && action !== "mpu-abort") throw new Error("送信を中止しました。");
    const ctl = new AbortController();
    const cancel=()=>ctl.abort();
    init.signal?.throwIfAborted();
    init.signal?.addEventListener("abort",cancel,{once:true});
    const timer = setTimeout(cancel, timeoutMs);
    let res, j;
    try {
      if (task) task.abort = () => ctl.abort();
      if (task?.recheck || session.ownerChanged) {
        const check = await appFetch("/api/config", {signal: ctl.signal, cache: "no-store"}, { probe: true });
        const cfg = await check.json().catch((e) => { if (ctl.signal.aborted) throw e; return {}; });
        if (!check.ok) throw storeError(check.status, "利用者を確認できません。");
        if (!cfg?.storePrefix) throw Object.assign(new Error("ログインと保存先を確認してください。"), { network: true });
        if (!session.storePrefix || cfg.storePrefix !== session.storePrefix || (session.owner && cfg.userId !== session.owner)) {
          session.ownerChanged = true;
          throw Object.assign(new Error("保存先が変わりました。元の利用者でログインしてください。"), { status: 409, code:"STORE_CHANGED" });
        }
        session.ownerChanged = false;
        if (task) task.recheck = false;
      }
      res = await appFetch(`/api/store/${action}?name=${encodeURIComponent(`${session.name}/${name}`)}${extra}`, {
        ...init, headers: { ...init.headers, "X-Store-Prefix": encodeURIComponent(session.storePrefix) }, signal: ctl.signal,
      });
      j = await res.json().catch((e) => { if (ctl.signal.aborted) throw e; return {}; });
    } catch (e) {
      // 仕上げは、返事だけが届かなかったこともある。送り直せば、Worker が完了済みかどうかを確かめて返す
      throw ctl.signal.aborted ? Object.assign(new Error("時間内に返事がありませんでした。"), { status: 408, temporary: true }) : e;
    } finally { clearTimeout(timer); init.signal?.removeEventListener("abort",cancel); if (task) task.abort = null; }
    if (j?.code === "STORE_CHANGED") session.ownerChanged = true;
    if (!res.ok) throw storeError(res.status, j?.error ?? `HTTP ${res.status}`, j?.code);
    const expected = session.storePrefix + session.name + "/" + name;
    const valid = j?.ok === true && j.key === expected && ({
      put: () => j.size === new Blob([init.body]).size,
      "mpu-create": () => typeof j.uploadId === "string" && !!j.uploadId && typeof j.recordingId === "string" && !!j.recordingId,
      "mpu-part": () => j.partNumber === Number(new URLSearchParams(extra).get("part")) &&
        typeof j.etag === "string" && !!j.etag && j.size === init.body.size,
      "mpu-complete": () => Number.isSafeInteger(j.size) && j.size > 0,
      "mpu-abort": () => true,
    })[action]();
    if (!valid) throw Object.assign(new Error("R2 の保存応答を確認できませんでした。ログインと保存先を確認してください。"),{code:"invalid"});
    return j;
  }

  function consumeRecovery() {
    if (!recoveryPending || transfers.size) return false;
    recoveryPending = false;
    return true;
  }

  const {send:manualSend,resendText}=manualTransfers(browser,$,storeFetch);
  return { manualSend, resendText, appFetch, storeFetch, reasonFor, transfer, transfers, whenOnline, consumeRecovery };
}
