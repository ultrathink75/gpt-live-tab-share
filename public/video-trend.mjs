// 最後の測定から最大5分。診断画面を閉じている間も数値だけを残す。
const WINDOW_MS = 300000, MAX_ROWS = 100;
const units = {
  fps:"fps", sentKbps:"kbps", rttMs:"ms", lossPercent:"%", availableKbps:"kbps",
  encodeMs:"ms/枚", drawFps:"fps", drawMs:"ms/回"
};
const clock = time => new Date(time).toTimeString().slice(0,8);

export function createVideoTrend($) {
  const rows = [];
  const select = $("trendMetric");
  let dirty = false, chosen = false;

  function add(time, video, mix, startsSegment) {
    const last = rows.at(-1);
    if (last && time < last.time) clear();
    if (rows.at(-1)?.time === time) return;
    // 生の統計、接続先、機器名は保存しない。欠測と実測の 0 を区別する。
    const row = {time};
    for (const key of Object.keys(units)) {
      const value = key === "drawFps" || key === "drawMs" ? mix?.[key] : video?.[key];
      if (Number.isFinite(value) && value >= 0) row[key] = value;
    }
    for (const key of ["cpuLimited","encodeSlow","bandwidthLimited","degraded","viaPeer"]) {
      if (typeof video?.[key] === "boolean") row[key] = video[key];
    }
    if (Object.keys(row).length === 1) return;
    if (startsSegment || !last || time - last.time > 5000) row.segmentStart = true;
    rows.push(row);
    while (rows.length > MAX_ROWS || time - rows[0].time > WINDOW_MS) rows.shift();
    dirty = true;
  }

  function clear() {
    rows.length = 0;
    dirty = true;
    render();
  }

  function render() {
    if (!dirty) return;
    dirty = false;
    $("videoTrend").hidden = !rows.length;
    $("trendPath").setAttribute("d","");
    $("trendRange").textContent = $("trendSummary").textContent = "";
    if (!rows.length) return;
    if (!chosen && !rows.some(row => row[select.value] != null)) {
      select.value = Object.keys(units).find(key => rows.some(row => row[key] != null)) ?? "fps";
    }
    const key = select.value;
    const first = rows[0].time, last = rows.at(-1).time;
    $("trendRange").textContent = clock(first)+" 〜 "+clock(last)+"（最大5分）";
    const values = rows.map(row => row[key]).filter(Number.isFinite);
    $("trendChart").hidden = !values.length;
    if (!values.length) {
      $("trendSummary").textContent = "この期間に測定値はありません。";
      return;
    }
    const max = Math.max(...values), min = Math.min(...values);
    const unit = units[key];
    const peak = rows.findLast(row => row[key] === max);
    $("trendSummary").textContent = `最小 ${min} ・ 最大 ${max} ${unit}（${values.length}件）` +
      (min === max ? "" : `　最大値の最終時刻 ${clock(peak.time)}`);
    // 横軸は実際の経過時間。再接続・送信元変更・欠測をまたいで線を引かない。
    let path = "", connected = false;
    for (const row of rows) {
      if (row[key] == null) { connected = false; continue; }
      const x = last === first ? 150 : 3 + (row.time-first)*294/(last-first);
      const y = 65 - (max ? row[key]/max*60 : 0);
      const join = connected && !row.segmentStart;
      path += (join ? "L" : "M")+x.toFixed(1)+" "+y.toFixed(1)+(join ? "" : "h0.01");
      connected = true;
    }
    $("trendPath").setAttribute("d",path);
  }
  select.onchange = () => { chosen = dirty = true; render(); };
  return {add, clear, render, get length(){return rows.length;}, exportRows:()=>rows.map(row=>({...row}))};
}
