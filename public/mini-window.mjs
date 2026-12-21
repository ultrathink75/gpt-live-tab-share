export function setupMiniWindow({ window, document }, { ui, markActive }) {
  // ===== 小窓（Document Picture-in-Picture。Chrome・Edge のパソコン版）=====
  // 共有したタブで操作しているあいだも、字幕と「次はどこ？」が見えるように、小さな窓を手前に浮かべる。
  if (!window.documentPictureInPicture) return;
  ui.pip.classList.remove("hidden");
  let pipWin = null, opening = false;
  ui.pip.onclick = async () => {
    if (pipWin) { pipWin.close(); return; }
    if (opening) return;
    opening = true;
    try {
      pipWin = await window.documentPictureInPicture.requestWindow({ width: 420, height: 320 });
    } catch (e) {
      ui.status.textContent = "小窓を出せませんでした：" + e.message;
      return;
    } finally { opening = false; }
    for (const sheet of document.styleSheets) {
      try {
        const style = pipWin.document.createElement("style");
        style.textContent = [...sheet.cssRules].map((r) => r.cssText).join("\n");
        pipWin.document.head.append(style);
      } catch { /* 読めないスタイルは飛ばす */ }
    }
    const copyAppearance=()=>{
      if (!pipWin?.document.documentElement) return;
      for (const key of ["theme","scale"]) pipWin.document.documentElement.dataset[key]=document.documentElement.dataset[key] || "";
    };
    copyAppearance();
    const observer=window.MutationObserver && new window.MutationObserver(copyAppearance);
    observer?.observe(document.documentElement,{attributes:true,attributeFilter:["data-theme","data-scale"]});
    pipWin.document.title = "画面コーチ";
    pipWin.document.body.className = "pip";
    pipWin.document.body.append(ui.mini);
    ui.pip.textContent = "小窓を閉じる";
    for (const type of ["click", "keydown"]) pipWin.addEventListener(type, markActive, true);
    pipWin.addEventListener("pagehide", () => {
      observer?.disconnect();
      ui.miniHome.append(ui.mini);
      pipWin = null;
      ui.pip.textContent = "小窓を出す";
    }, { once: true });
  };
}
