import { createMicrophonePicker } from "./microphone.mjs";

// マイク入力と送信トラックは接続単位。ミュートは再接続をまたいで維持する。
export function createCallMicrophone(browser, {
  $, ui, miniMute, rtc, sessionAudio, call, log, addNote, showWarn, instruct
}) {
  let microphone, micAnalyser;
  let micSender = null, micLost = false, muted = false;
  function syncMic() {
    microphones.lock(!!switchingMic || (!ui.stop.disabled && (!call.ready || call.userEnding)));
    for (const track of microphone?.getAudioTracks() ?? []) track.enabled = !muted;
    for (const button of [$("mute"), miniMute]) {
      button.disabled = !call.ready || call.userEnding || micLost;
      button.textContent = micLost ? "マイク未接続" : muted ? "ミュート解除" : button === miniMute ? "ミュート" : "マイクをミュート";
      button.classList.toggle("on", muted);
      button.setAttribute("aria-pressed", String(muted));
    }
    if (!call.ready || micLost) $("micAnnouncement").textContent = "";
    if (muted || micLost || !call.ready) $("inputLevel").value = 0;
  }
  $("mute").onclick = miniMute.onclick = () => {
    if (!call.ready || call.userEnding || micLost) return;
    muted = !muted;
    $("micAnnouncement").textContent = muted ? "マイクをミュートしました。" : "マイクのミュートを解除しました。";
    syncMic();
  };
  let switchingMic = null;
  const microphones = createMicrophonePicker(browser, $, switchMicrophone);
  function setMicLost(lost) {
    micLost = lost;
    syncMic();
    ui.fixMic.classList.toggle("hidden", !lost);
    ui.fixMic.disabled = !!switchingMic;
  }
  function useMicrophone(media) {
    microphone = media;
    setMicLost(false);
    micAnalyser = sessionAudio.replace(call.audioCtx, "mic", media);
    // 抜けた、ほかのアプリに取られた、許可が取り消された。こちらから stop() したときは ended は来ない
    for (const t of media.getAudioTracks()) t.addEventListener("ended", () => {
      if (microphone !== media) return;
      setMicLost(true);
      log("microphone ended");
      addNote("— マイクが外れました —");
      showWarn("マイクが外れました。あなたの声は届いていません。「マイクをつなぎ直す」を押してください。", 30000);
      if (call.ready) instruct("アプリからの合図：相手のマイクが外れて、声が届かなくなりました。「マイクが外れたようです。画面コーチのページでつなぎ直してください」と、ひとことだけ伝えてください。");
    });
  }
  ui.fixMic.onclick = () => switchMicrophone();
  async function switchMicrophone(id) {
    const connection = rtc.peer, sender = micSender;
    if (!connection || !sender || switchingMic || !call.ready || call.userEnding) return false;
    switchingMic = sender;
    microphones.lock(true);
    ui.fixMic.disabled = true;
    let media;
    try {
      media = await microphones.acquire(id);
      for (const track of media.getAudioTracks()) track.enabled = false;
      if (connection !== rtc.peer || call.userEnding) { media.getTracks().forEach(t => t.stop()); return false; }
      await sender.replaceTrack(media.getAudioTracks()[0]);
      if (connection !== rtc.peer || call.userEnding) { media.getTracks().forEach(t => t.stop()); return false; }
      if (media.getAudioTracks()[0].readyState === "ended") {
        await sender.replaceTrack(microphone.getAudioTracks()[0]);
        throw new Error("microphone ended");
      }
      microphone?.getTracks().forEach((t) => t.stop());
      useMicrophone(media);
      addNote("— マイクをつなぎ直しました —");
      showWarn(id === undefined ? "マイクをつなぎ直しました。" : "マイクを切り替えました。");
      return true;
    } catch (e) {
      media?.getTracks().forEach((t) => t.stop());
      log("microphone");
      if (connection !== rtc.peer) return;
      showWarn("マイクを使えませんでした。接続と、ブラウザのマイクの許可を確かめてください。", 15000);
      return false;
    } finally {
      if (sender === switchingMic) {
        switchingMic = null;
        ui.fixMic.disabled = false;
        syncMic();
      }
    }
  }

  function disconnect() {
    microphone?.getTracks().forEach((t) => t.stop());
    microphone = undefined;
    micSender = null;
    switchingMic = null;
    setMicLost(false);
    micAnalyser = undefined;
  }

  function checkAfterWake() {
    void microphones.list();
    const track=microphone?.getAudioTracks()[0];
    if (!track || track.readyState==="ended") setMicLost(true);
  }

  return {
    picker: microphones,
    sync: syncMic,
    use: useMicrophone,
    disconnect, checkAfterWake,
    resetMute() { muted = false; },
    setSender(sender) { micSender = sender; },
    get stream() { return microphone; },
    get muted() { return muted; },
    get lost() { return micLost; },
    get analyser() { return micAnalyser; },
    get switching() { return !!switchingMic; }
  };
}
