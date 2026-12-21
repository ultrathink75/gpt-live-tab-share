const key = "tabCoachOverlay.v1";
const defaults = {mode:"inset", swapped:false, size:"26", position:"br", x:1, y:1};
const clamp = n => Math.min(1,Math.max(0,n));

function read(browser) {
  try {
    const saved = JSON.parse(browser.localStorage.getItem(key));
    if (saved && ["inset","split"].includes(saved.mode) && typeof saved.swapped === "boolean" &&
        ["18","26","36"].includes(saved.size) && ["tl","tr","bl","br","free"].includes(saved.position) &&
        Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
      return {...saved,x:clamp(saved.x),y:clamp(saved.y)};
    }
  } catch { /* 保存できないブラウザーでも操作可能 */ }
  return {...defaults};
}

export function createOverlayLayout(browser, $) {
  const mode = $("overlayMode"), size = $("overlaySize"), position = $("overlayPosition");
  let state = read(browser), committed = false, revision = 0;
  function save() {
    if (!committed) return;
    try { browser.localStorage.setItem(key,JSON.stringify(state)); } catch { /* 端末内の保存は任意 */ }
  }
  function update() {
    revision++;
    mode.value = state.mode;
    size.value = state.size;
    position.value = state.position;
    const split = state.mode === "split";
    size.parentElement.hidden = position.parentElement.hidden = split;
    const [main, sub] = state.swapped ? ["カメラ","画面"] : ["画面","カメラ"];
    $("overlayDescription").textContent = split
      ? "左に" + main + "、右に" + sub + "を表示します。"
      : main + "に" + sub + "を重ねます。小窓はドラッグまたは矢印キーで移動できます。";
    save();
  }
  mode.onchange = () => { state.mode = mode.value; update(); };
  size.onchange = () => { state.size = size.value; update(); };
  position.onchange = () => {
    state.position = position.value;
    state.x = position.value.endsWith("l") ? 0 : 1;
    state.y = position.value.startsWith("t") ? 0 : 1;
    update();
  };
  $("overlaySwap").onclick = () => { state.swapped = !state.swapped; update(); };
  $("overlayReset").onclick = () => { state = {...defaults}; update(); };
  update();

  // object-fit:contain の余白を除いた範囲で移動量を正規化する。
  function bind(target, w, h) {
    const handle = browser.document.createElement("div");
    handle.className = "overlayDrag";
    handle.tabIndex = 0;
    handle.hidden = true;
    handle.setAttribute("role","group");
    handle.setAttribute("aria-label","小窓を移動（矢印キー）");
    target.parentElement.append(handle);
    let box, drag, rangeX, rangeY;
    function place() {
      handle.hidden = !box;
      if (!box) return;
      const width = target.clientWidth, height = target.clientHeight;
      const scale = Math.min(width/w,height/h);
      rangeX = box.dx*scale;
      rangeY = box.dy*scale;
      Object.assign(handle.style,{
        left:((width-w*scale)/2+box.x*scale)+"px", top:((height-h*scale)/2+box.y*scale)+"px",
        width:box.width*scale+"px",height:box.height*scale+"px"
      });
    }
    const observer = new browser.window.ResizeObserver(place);
    observer.observe(target);
    function move(x,y) {
      revision++;
      if (state.position !== "free") position.value = state.position = "free";
      state.x = clamp(x);
      state.y = clamp(y);
    }
    handle.onpointerdown = event => {
      if (event.button !== 0 || drag || !rangeX || !rangeY) return;
      handle.setPointerCapture(event.pointerId);
      drag = {id:event.pointerId, x:event.clientX, y:event.clientY, startX:state.x, startY:state.y};
    };
    handle.onpointermove = event => {
      if (drag?.id !== event.pointerId || !rangeX || !rangeY) return;
      move(drag.startX+(event.clientX-drag.x)/rangeX, drag.startY+(event.clientY-drag.y)/rangeY);
    };
    handle.onlostpointercapture = () => { drag = null; save(); };
    handle.onkeydown = event => {
      const delta = {ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[event.key];
      if (!delta) return;
      event.preventDefault();
      move(state.x+delta[0]*.025,state.y+delta[1]*.025);
      save();
    };
    return {
      sync(next) {
        if (next === box || (next && box && next.x===box.x && next.y===box.y &&
            next.width===box.width && next.height===box.height)) return;
        box = next;
        place();
      },
      dispose() { observer.disconnect(); handle.remove(); }
    };
  }
  return {bind, get revision() {return revision;}, get state() {return state;}, commit() { committed = true; save(); }};
}
