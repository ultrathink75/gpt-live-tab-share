// 取得・録画用のトラックは変更せず、送信用の上限だけを変える。
export const QUALITY = {
  sharp: { w: 1920, h: 1080, fps: 2, bitrate: 1_500_000 },
  normal: { w: 1280, h: 720, fps: 5, bitrate: 1_000_000 },
};
const COMBINED = { fps: 15, bitrate: 2_000_000 };
const CAMERA = { fps: 15, bitrate: 1_000_000 };
const PERIOD = 3000;
const RESPONSE_MS = 2 * PERIOD;
const RETRY_PRIMARY_MS = 30000;
const LOSS_SAMPLES = 10;
const levels = ["通常", "軽量", "低帯域"];
const reasons = { network:"通信悪化", cpu:"CPU 制限", encode:"エンコード遅延" };

function modeLabel(state) {
  if (!state.auto) return "固定";
  const causes = [...new Set(state.steps.flat())];
  const level = state.level === 2 && !causes.includes("network") ? "最軽量" : levels[state.level];
  return causes.length ? level+"／調整理由 "+causes.map(key=>reasons[key]).join("＋") : level;
}

function resetStreaks(s) {
  s.streak = {network:0, cpu:0, encode:0};
  s.good = 0;
  s.stableSince = null;
  s.losses = [];
}

function profile(base, level) {
  // 合成時はカメラの動きを残し、軽量段階では画面の文字のため解像度を維持する。
  if (base === COMBINED && level === 1) return { fps: 8, bitrate: 1_000_000, scale: 1 };
  if (base === COMBINED && level === 2) return { fps: 3, bitrate: 350_000, scale: 2 };
  if (level === 2) return { fps: 1, bitrate: 300_000, scale: 2 };
  if (level === 1) return { fps: Math.ceil(base.fps / 2), bitrate: 650_000, scale: 1 };
  return { ...base, scale: 1 };
}

// 音声や未選択の経路の統計を混ぜない。送信量の少なさだけでは静止画を区別できない。
function measure(report, state, viaPeer) {
  const stats = [...report.values()];
  const streams = stats.filter(r => r.type === "outbound-rtp" && (r.kind ?? r.mediaType) === "video" && r.active !== false);
  const out = streams[0];
  if (!out) return null;
  // トラック指定が反映されず、複数の映像や異なる入力が返った場合は判定しない。
  if (viaPeer) {
    const source = report.get(out.mediaSourceId);
    if (streams.length !== 1 || (source?.trackIdentifier && source.trackIdentifier !== state.track.id)) return null;
  }
  // 同じ統計が再配信されても、連続する悪化や回復として扱わない。
  const prev = state.counters;
  const sameSource = prev && prev.id === out.id && prev.ssrc === out.ssrc;
  if (sameSource && Number.isFinite(out.timestamp) && out.timestamp <= prev.timestamp) return null;
  const remote = report.get(out.remoteId) ?? stats.find(r => r.type === "remote-inbound-rtp" && r.localId === out.id);
  const pair = report.get(report.get(out.transportId)?.selectedCandidatePairId);
  // 受信報告の更新がない場合、同じ損失率を連続して数えない。
  const fresh = remote && (remote.timestamp == null || remote.timestamp !== state.lastReport);
  if (fresh) state.lastReport = remote.timestamp;
  const loss = fresh && remote.fractionLost <= 1 ? remote.fractionLost : undefined;
  const rtt = pair?.currentRoundTripTime ?? (fresh ? remote.roundTripTime : undefined);
  const capacity = pair?.availableOutgoingBitrate;
  const limited = out.qualityLimitationReason === "bandwidth";
  const valid = n => Number.isFinite(n) && n >= 0;
  const networkMeasured = limited || [loss,capacity].some(valid);
  const actual = {};
  if (valid(out.framesPerSecond)) actual.fps = Math.round(out.framesPerSecond*10)/10;
  if (out.qualityLimitationReason === "cpu") actual.cpuLimited = true;
  // 同じ送信元の連続する標本で差分を取る。回線の推定帯域と実際の送信量は区別する。
  const {id,ssrc,timestamp,framesSent,bytesSent,framesEncoded,totalEncodeTime} = out;
  const elapsed = timestamp - prev?.timestamp;
  if (prev && (!sameSource || elapsed > 3 * PERIOD || elapsed < 0)) resetStreaks(state);
  const freshVideo = timestamp == null || (valid(timestamp) &&
    (!sameSource || !valid(prev.timestamp) || elapsed > 0));
  let encodeMs;
  if (id && sameSource && valid(timestamp) && valid(prev.timestamp) &&
      elapsed > 0 && elapsed <= 3 * PERIOD) {
    const delta = (value, old) => valid(value) && valid(old) && value >= old ? value - old : null;
    const sent = delta(framesSent, prev.framesSent);
    const bytes = delta(bytesSent, prev.bytesSent);
    const encoded = delta(framesEncoded, prev.framesEncoded);
    const seconds = delta(totalEncodeTime, prev.totalEncodeTime);
    if (actual.fps == null && sent != null) actual.fps = Math.round(sent * 10000 / elapsed) / 10;
    if (bytes != null) actual.sentKbps = Math.round(bytes * 8 / elapsed);
    if (encoded && seconds != null) {
      actual.encodeMs = Math.round(seconds * 10000 / encoded) / 10;
      // 静止後の単発フレームは診断にだけ使い、自動調整の根拠にしない。
      if (encoded >= 2) encodeMs = seconds * 1000 / encoded;
    }
  }
  state.counters = {id,ssrc,timestamp,framesSent,bytesSent,framesEncoded,totalEncodeTime};
  if (valid(out.frameWidth) && valid(out.frameHeight) && out.frameWidth && out.frameHeight) {
    actual.width = out.frameWidth;
    actual.height = out.frameHeight;
  }
  const current = profile(state.base, state.level);
  const higher = profile(state.base, Math.max(0,state.level-1));
  const budget = current.bitrate;
  // 1回の受信報告はパケットが少なく、同じ回線でも値がばらつく。大きな損失はすぐに、それ以外は直近の平均も見て判断する。
  if (valid(loss)) state.losses = [...state.losses, loss].slice(-LOSS_SAMPLES);
  const meanLoss = state.losses.reduce((sum, n) => sum + n, 0) / state.losses.length;
  const lossy = valid(loss) && (loss >= .08 || (loss >= .05 && meanLoss >= .05));
  const bad = limited || lossy || (valid(capacity) && capacity < budget * .65);
  const good = !bad && (!valid(loss) || loss <= .015) &&
    (!valid(capacity) || capacity >= higher.bitrate * .85);
  // 送信上限での1コマの時間を基準にする。戻すときは次の段階でも余裕を求める。
  const slow = encodeMs != null && encodeMs >= (1000 / current.fps) * .8;
  if (slow) actual.encodeSlow = true;
  const cpu = out.qualityLimitationReason === "cpu";
  const cpuClear = out.qualityLimitationReason === "none";
  const overloaded = { network:bad, cpu:freshVideo && cpu, encode:slow };
  const recovered = {
    network:networkMeasured && good,
    cpu:freshVideo && cpuClear,
    encode:encodeMs != null && encodeMs <= (1000 / higher.fps) * .5
  };
  // 下げた原因の統計が欠けている間は、別の指標だけで上限を戻さない。
  const canRaise = good && !cpu && (encodeMs == null || recovered.encode) &&
    state.steps.every(step => step.every(key => recovered[key]));
  // 中程度の損失からの試行には損失率と次段の帯域の両方が必要。単発の悪い値では待ち時間をやり直さない。
  const canProbe = !limited && valid(loss) && meanLoss <= .035 &&
    valid(capacity) && capacity >= higher.bitrate && !cpu &&
    (encodeMs == null || recovered.encode) &&
    state.steps.some(step => step.includes("network")) &&
    state.steps.every(step => step.every(key => key === "network" || recovered[key]));
  // 統計レポートそのものには ID や接続先も含まれる。診断には集計値だけを残す。
  const metrics = {
    ...actual,
    rttMs: valid(rtt) ? Math.round(rtt*1000) : null,
    lossPercent: valid(loss) ? Math.round(loss*1000)/10 : null,
    availableKbps: valid(capacity) ? Math.round(capacity/1000) : null,
    bandwidthLimited: limited,
    degraded: networkMeasured ? bad : null
  };
  return {
    overloaded, canRaise, canProbe,
    metrics: networkMeasured || valid(rtt) || Object.keys(actual).length ? metrics : undefined,
    measured: networkMeasured || (freshVideo && (cpu || cpuClear)) || encodeMs != null
  };
}

export function createVideoQuality(display, onSample) {
  let state;
  const pending = new WeakMap();
  const reads = new WeakMap();

  // 通常の要求が残っている間は同じ映像を指定して接続側から取得する。
  // 切り替え前の未完了分も含め、送信元ごとの取得上限は合計2件。
  async function readStats(s, now) {
    const {sender, peer, track} = s;
    const active = reads.get(sender) ?? {primary:0, peer:0};
    if (active.primary + active.peer >= 2) return null;
    const viaPeer = !!peer && !active.peer &&
      (!s.primary || active.primary > 0 || now < s.retryAt);
    if (!viaPeer && !s.primary) return null;
    const key = viaPeer ? "peer" : "primary";
    const started = Date.now();
    let request;
    try { request = viaPeer ? peer.getStats(track) : sender.getStats(); }
    catch { return {viaPeer}; }
    reads.set(sender, active);
    active[key]++;
    const result = Promise.resolve(request).finally(() => { active[key]--; });
    let timer;
    const timeout = new Promise(resolve => {
      s.cancelRead = () => resolve(null);
      timer = setTimeout(s.cancelRead, RESPONSE_MS);
    });
    try {
      const report = await Promise.race([result, timeout]);
      // 背面タブやスリープでタイマーが遅れた場合も古い応答を使わない。
      const age = Date.now() - started;
      return report && age >= 0 && age < RESPONSE_MS ? {report, viaPeer} : null;
    } catch {
      return {viaPeer};
    } finally {
      clearTimeout(timer);
      s.cancelRead = null;
    }
  }

  function detach() {
    state?.cancelRead?.();
    clearTimeout(state?.writeTimer);
    state = null;
  }

  function show(s, message) {
    if (state !== s) return;
    if (s.writeSlow) return display("送信画質の変更を待っています。映像の測定は続けます。");
    if (s.readSlow) return display("映像統計の応答待ちです。現在の送信設定を維持し、再測定します。");
    if (s.writeFailed) return display("送信画質を設定できません。ブラウザーの制御で続けます。");
    const q = profile(s.base,s.level);
    const mode = s.auto ? "自動・" + modeLabel(s) : s.noStats ? "固定・通信統計なし" : "固定";
    display(message ?? `送信上限（${mode}）　${q.fps} fps ・ ${q.bitrate / 1000} kbps` +
      (s.scaled && q.scale > 1 ? ` ・ 縦横の目標 ${Math.round(100/q.scale)}%` : ""));
  }

  // 同じ sender の setParameters は直列化し、再試行も毎回新しい transactionId を取得する。
  async function writeProfile({s, level, causes}) {
    const {sender,base} = s;
    const q = profile(base,level);
    for (const attempt of ["full","scale","basic"]) {
      if (state !== s) return;
      try {
        const p = sender.getParameters();
        if (!p.encodings?.length) break;
        const encoding = p.encodings[0];
        encoding.maxFramerate = q.fps;
        encoding.maxBitrate = q.bitrate;
        if (attempt !== "basic") encoding.scaleResolutionDownBy = q.scale;
        else if (encoding.scaleResolutionDownBy > 1) encoding.scaleResolutionDownBy = 1;
        if (attempt === "full") p.degradationPreference = base === CAMERA ? "balanced" : "maintain-resolution";
        else delete p.degradationPreference;
        await sender.setParameters(p);
        if (state !== s) return;
        if (level > s.level) s.steps.push(causes);
        else if (level < s.level) s.steps.pop();
        s.level = level;
        s.scaled = attempt !== "basic";
        finishWrite(s);
        return;
      } catch { /* 実装によって未対応の項目を省いて再試行 */ }
    }
    s.auto = false;
    s.writeFailed = true;
    finishWrite(s);
  }

  function finishWrite(s) {
    clearTimeout(s.writeTimer);
    s.writeSlow = s.applying = false;
    show(s);
  }

  // 変更中も測定は続ける。連打時は実行中の変更と最新の予約だけを保持する。
  function apply(s, level, causes) {
    const {sender} = s;
    s.applying = true;
    s.writeTimer = setTimeout(() => {
      if (state !== s) return;
      s.writeSlow = true;
      show(s);
    }, RESPONSE_MS);
    const next = {s, level, causes};
    const running = pending.get(sender);
    if (running) {
      running.next = next;
      return running.job;
    }
    const queue = {next};
    pending.set(sender, queue);
    queue.job = Promise.resolve().then(async () => {
      try {
        while (queue.next) {
          const job = queue.next;
          queue.next = null;
          await writeProfile(job);
        }
      } finally { pending.delete(sender); }
    });
    return queue.job;
  }

  function configure(sender, kind, quality, enabled, {peer, track} = {}) {
    detach();
    const base = kind === "combined" ? COMBINED : kind === "screen" ? QUALITY[quality] ?? QUALITY.sharp : CAMERA;
    const primary = typeof sender.getStats === "function";
    if (typeof peer?.getStats !== "function" || !track || sender.track !== track) peer = null;
    const auto = base !== CAMERA && enabled && (primary || !!peer);
    state = {probeDelay:30_000,probeAt:null,sender,base,auto,primary,peer,track,retryAt:0,noStats:base !== CAMERA && enabled && !auto,level:0,steps:[],missing:0,busy:false,readSlow:false,last:null};
    resetStreaks(state);
    display("");
    return apply(state,0);
  }

  function currentTrack(s) {
    return state === s && (!s.peer || (s.sender.track === s.track && s.track.readyState !== "ended"));
  }

  async function sample(now, showActual = false) {
    const s = state;
    if (!s || (!s.auto && !showActual) || (!s.primary && !s.peer) || s.busy || (s.last !== null && now >= s.last && now - s.last < PERIOD)) return;
    if (s.last !== null && (now < s.last || now - s.last > PERIOD * 3)) {
      resetStreaks(s);
      s.retryAt = 0;
      s.counters = null;
    }
    s.last = now;
    s.busy = true;
    try {
      if (!currentTrack(s)) return;
      const reading = await readStats(s, now);
      if (!currentTrack(s)) return;
      let result;
      if (reading) {
        const {report, viaPeer} = reading;
        try {
          if (report) result = measure(report, s, viaPeer);
        } catch { /* 不完全な統計で通話を止めない */ }
        // 通常経路の失敗時は30秒後に戻す。代替経路も失敗したら次回すぐ戻す。
        if (s.peer && s.primary && !result) s.retryAt = viaPeer ? 0 : now + RETRY_PRIMARY_MS;
        if (result?.metrics && viaPeer) result.metrics.viaPeer = true;
      }
      const timedOut = reading === null;
      if (s.readSlow !== timedOut) {
        s.readSlow = timedOut;
        show(s);
      }
      s.metrics = result?.metrics;
      const first = s.measuredAt == null || s.missing > 0;
      s.measuredAt = now;
      if (!s.readSlow) onSample?.(now, s.metrics, first);
      if (!s.auto || s.applying) return;
      if (!result?.measured) {
        resetStreaks(s);
        if (++s.missing === 3) show(s, "通信・処理負荷の統計を取得できません。現在の送信設定を維持します。");
        return;
      }
      if (s.missing >= 3) show(s);
      s.missing = 0;
      const causes = [];
      for (const key of Object.keys(reasons)) {
        s.streak[key] = result.overloaded[key] ? Math.min(2, s.streak[key]+1) : 0;
        if (s.streak[key] >= 2) causes.push(key);
      }
      s.good = s.level > 0 && result.canRaise ? s.good + 1 : 0;
      if (s.probeAt !== null && now - s.probeAt >= 30_000) {
        s.probeAt = null;
        s.probeDelay = 30_000;
      }
      if (s.level && result.canProbe) s.stableSince ??= now;
      else s.stableSince = null;
      if (causes.length && s.level < 2) {
        if (s.probeAt !== null) {
          s.probeDelay = Math.min(120_000, s.probeDelay * 2);
          s.probeAt = null;
        }
        resetStreaks(s);
        return apply(s, s.level + 1, causes);
      } else if (s.good >= 5 && s.level > 0) {
        s.probeDelay = 30_000;
        s.probeAt = null;
        resetStreaks(s);
        return apply(s, s.level - 1);
      } else if (s.stableSince !== null && now - s.stableSince >= s.probeDelay) {
        s.probeAt = now;
        resetStreaks(s);
        return apply(s, s.level - 1);
      }
    } finally { s.busy = false; }
  }
  function stop() {
    detach();
    display("");
  }
  function snapshot(now) {
    if (!state?.metrics || now < state.measuredAt || now-state.measuredAt > 3*PERIOD) return null;
    return {...state.metrics, mode:modeLabel(state)};
  }
  return {
    configure, sample, stop, snapshot,
    get waiting() { return state?.writeSlow ? "settings" : state?.readSlow ? "stats" : null; }
  };
}
