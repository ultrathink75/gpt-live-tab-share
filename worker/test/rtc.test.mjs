import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { createRtc } from "../../public/rtc.mjs";

test("ICE 収集中の接続を破棄すると待機が解け、古いイベントは次の接続に届かない", async t => {
  const waiting = Promise.withResolvers();
  class Peer extends EventTarget {
    iceGatheringState = "gathering";
    addTransceiver() { return {}; }
    createDataChannel() {
      this.channel = new EventTarget();
      this.channel.close = () => this.channel.dispatchEvent(new Event("close"));
      return this.channel;
    }
    async createOffer() { return {}; }
    async setLocalDescription() { this.localDescription = { sdp: "offer" }; }
    addEventListener(type, listener) {
      super.addEventListener(type, listener);
      if (type === "icegatheringstatechange") waiting.resolve();
    }
    close() { this.closed = true; }
  }
  const events = [];
  const rtc = createRtc({ RTCPeerConnection: Peer, RTCRtpSender: {}, setTimeout }, {
    log() {}, isFinalized: () => false,
    onConnectionLost: () => events.push("lost"),
    onConnectTimeout: () => events.push("timeout"),
    onEvent: async event => events.push(event.type)
  });
  t.after(rtc.close);
  const microphone = { getAudioTracks: () => [] };
  const first = rtc.open();
  const offer = rtc.offer(first, microphone);
  await waiting.promise;
  const second = rtc.open();
  assert.equal(first.closed, true);
  assert.equal(getEventListeners(first, "icegatheringstatechange").length, 0);
  assert.equal(await offer, undefined);
  second.iceGatheringState = "complete";
  assert.equal((await rtc.offer(second, microphone)).sdp, "offer");
  rtc.connected();
  first.connectionState = "failed";
  first.dispatchEvent(new Event("connectionstatechange"));
  first.channel.dispatchEvent(new MessageEvent("message", { data: '{"type":"old"}' }));
  second.channel.dispatchEvent(new MessageEvent("message", { data: '{"type":"new"}' }));
  assert.deepEqual(events, ["new"]);
});
