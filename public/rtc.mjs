export function createRtc(browser, {
  log, onEvent, onAudio, onConnectionLost, onConnectTimeout, isFinalized
}) {
  const { RTCPeerConnection, RTCRtpSender, setTimeout } = browser;
  let peer, events, connectTimer, discTimer, cancelIce, lifetime;
  const CONNECT_MS = 30_000;                      // マイクの許可のあと、会話が始まるまで待つ時間
  // ===== データチャネルへの送信 =====
  function send(obj) {
    if (events?.readyState !== "open") return false;
    try {
      events.send(JSON.stringify({ event_id: crypto.randomUUID(), ...obj }));
      return true;
    } catch {
      // 切断直前や送信バッファ不足の場合も終了処理を妨げない。本文は記録しない。
      log("data channel send failed");
      return false;
    }
  }
  // ===== 接続の部品 =====
  function preferH264(transceiver) {
    const caps = RTCRtpSender.getCapabilities?.("video");
    const h264 = caps?.codecs.filter((c) => /h264/i.test(c.mimeType)) ?? [];
    if (h264.length && transceiver.setCodecPreferences) {
      const rest = caps.codecs.filter((c) => !/h264/i.test(c.mimeType));
      try { transceiver.setCodecPreferences([...h264, ...rest]); } catch (e) { log("setCodecPreferences"); }
    } else if (!h264.length) {
      log("このブラウザは H.264 を送れない可能性があります");
    }
  }
  function wireConnection(connection, channel) {
    const options = { signal: lifetime.signal };
    connection.addEventListener("track", (e) => {
      if (e.track.kind === "audio" && connection === peer) onAudio(e.track);
    }, options);
    connection.addEventListener("connectionstatechange", () => {
      log("connection: " + connection.connectionState);
      if (connection !== peer) return;
      clearTimeout(discTimer);
      if (connection.connectionState === "failed") onConnectionLost();
      else if (connection.connectionState === "disconnected") discTimer = setTimeout(() => { if (connection === peer && connection.connectionState === "disconnected") onConnectionLost(); }, 5000);
    }, options);
    channel.addEventListener("message", ({ data }) => {
      if (channel !== events) return;
      try { void onEvent(JSON.parse(data)).catch(() => log("event processing failed")); } catch (e) { log("parse error"); }
    }, options);
    channel.addEventListener("close", () => {
      if (channel !== events || isFinalized()) return;
      onConnectionLost();
    }, options);
  }
  function waitIce(connection) {
    if (connection.iceGatheringState === "complete") return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("ICE の候補を集めるのに時間がかかりすぎました")), 10_000);
      cancelIce = () => finish();
      function check() {
        if (connection.iceGatheringState === "complete") finish();
      }
      function finish(error) {
        cancelIce = null;
        clearTimeout(timer);
        connection.removeEventListener("icegatheringstatechange", check);
        if (error) reject(error);
        else resolve();
      }
      connection.addEventListener("icegatheringstatechange", check);
      check();
    });
  }

  function close() {
    clearTimeout(connectTimer);
    clearTimeout(discTimer);
    cancelIce?.();
    // close に伴うイベントを、次の接続の切断として扱わない。
    const channel = events, connection = peer;
    events = peer = undefined;
    lifetime?.abort();
    lifetime = undefined;
    channel?.close();
    connection?.close();
  }

  function open() {
    close();
    peer = new RTCPeerConnection();
    lifetime = new AbortController();
    return peer;
  }

  async function offer(connection, microphone) {
    if (connection !== peer) return;
    connectTimer = setTimeout(() => onConnectTimeout(connection), CONNECT_MS);
    let micSender;
    for (const track of microphone.getAudioTracks()) micSender = connection.addTrack(track, microphone);
    // 最初の offer に映像の送信枠を作り、接続後に replaceTrack で共有を開始する。
    const video = connection.addTransceiver("video", { direction: "sendonly" });
    preferH264(video);
    events = connection.createDataChannel("oai-events");
    wireConnection(connection, events);
    const description = await connection.createOffer();
    if (connection !== peer) return;
    await connection.setLocalDescription(description);
    if (connection !== peer) return;
    await waitIce(connection);
    if (connection !== peer) return;
    const sdp = connection.localDescription?.sdp;
    if (!sdp) throw new Error("SDP offer がありません");
    return { sdp, video, micSender, signal: lifetime.signal };
  }

  return {
    open, offer, close, send,
    connected() { clearTimeout(connectTimer); },
    get peer() { return peer; },
  };
}
