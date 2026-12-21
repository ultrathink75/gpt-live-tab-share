export function setupPreview({document,window}, $, ui) {
  // 表示だけを変更し、送信・録画に使うトラックには触れない。
  const frame = $("previewFrame");
  const sizes = {normal:$("sizeNormal"), wide:$("sizeWide"), max:$("sizeMax")};
  function displaySize(mode) {
    frame.dataset.size = mode;
    for (const [key,button] of Object.entries(sizes)) {
      button.setAttribute("aria-pressed", String(key === mode));
    }
    sizes.normal.textContent = mode === "normal" ? "標準" : "元に戻す";
  }
  function restorePreview(mode = "normal", scroll = true) {
    const exiting = document.fullscreenElement === frame;
    displaySize(mode);
    if (exiting) void document.exitFullscreen().catch(() => {});
    if (scroll) frame.scrollIntoView({block:"start"});
  }
  sizes.normal.onclick = () => restorePreview();
  sizes.wide.onclick = () => restorePreview("wide");
  sizes.max.onclick = async () => {
    if (frame.dataset.size === "max") return;
    displaySize("max");
    // 全画面表示が使えない場合は CSS によるタブ内最大化を維持する。
    if (!frame.requestFullscreen || document.fullscreenEnabled === false) return;
    try {
      await frame.requestFullscreen();
      if (frame.dataset.size !== "max" && document.fullscreenElement === frame)
        await document.exitFullscreen();
    } catch { /* タブ内最大化 */ }
  };
  document.addEventListener("fullscreenchange", () => {
    if (document.fullscreenElement !== frame && frame.dataset.size === "max") restorePreview();
  });
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented || document.querySelector("dialog[open]")) return;
    if (["wide","max"].includes(frame.dataset.size)) restorePreview();
  });
  $("previewStop").onclick = () => {
    $("emergencyStop").click();
    restorePreview();
  };
  ui.caption.onkeydown = event => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    ui.caption.click();
  };
  ui.caption.onclick = () => {
    if (frame.dataset.size === "max") restorePreview("normal", false);
    ui.transcript.focus({preventScroll:true});
    ui.transcript.scrollIntoView({ behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "start" });
  };
  return restorePreview;
}
