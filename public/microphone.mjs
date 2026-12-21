// 明示的に選択した入力は再接続時にも固定し、取得に失敗しても既定に戻さない。
export function createMicrophonePicker(browser, $, change) {
  const media = browser.navigator.mediaDevices;
  const select = $("micDevice"), refresh = $("micRefresh"), status = $("micStatus");
  let selected = "", listing = 0, locked = false, asking = false, needsPermission = true;
  const supported = !!media?.enumerateDevices;
  $("micOptions").hidden = !supported;

  function lock(value) {
    locked = value;
    select.disabled = refresh.disabled = locked || asking;
  }

  async function list() {
    if (!supported) return;
    const token = ++listing;
    try {
      const devices = await media.enumerateDevices();
      if (token !== listing) return;
      const inputs = devices.filter(d => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default");
      select.replaceChildren(new browser.Option("ブラウザーの既定", ""));
      inputs.forEach((d,i) => select.add(new browser.Option((i+1)+" · "+(d.label || "マイク"), d.deviceId)));
      const missing = selected && !inputs.some(d => d.deviceId === selected);
      if (missing) select.add(new browser.Option("選択したマイク（未接続）", selected));
      select.value = selected;
      needsPermission = !devices.some(d => d.kind === "audioinput" && d.label);
      refresh.textContent = needsPermission ? "マイクを許可して一覧を更新" : "マイク一覧を更新";
      status.textContent = missing ? "選択したマイクを接続するか、別の入力を選んでください。" : "";
    } catch { status.textContent = "マイク一覧を取得できません。使用許可を確認してください。"; }
  }
  async function acquire(id = selected) {
    const audio = {echoCancellation:true, noiseSuppression:true};
    if (id) audio.deviceId = {exact:id};
    const stream = await media.getUserMedia({audio,video:false});
    const [track] = stream.getAudioTracks();
    if (!track || track.readyState === "ended" || (id && track.getSettings?.().deviceId !== id)) {
      stream.getTracks().forEach(t => t.stop());
      throw new browser.window.DOMException("microphone unavailable","NotFoundError");
    }
    return stream;
  }
  refresh.onclick = async () => {
    asking = true;
    lock(locked);
    let temporary;
    try {
      if (!selected && $("stop").disabled && needsPermission) temporary = await acquire("");
      await list();
    } catch { status.textContent = "マイクの接続と使用許可を確認してください。"; }
    finally {
      temporary?.getTracks().forEach(t => t.stop());
      asking = false;
      lock(locked);
    }
  };
  select.onchange = async () => {
    const id = select.value;
    if ($("stop").disabled) selected = id;
    else if (await change(id)) selected = id;
    select.value = selected;
    void list();
  };
  media?.addEventListener?.("devicechange",list);
  void list();
  return {acquire, list, lock};
}
