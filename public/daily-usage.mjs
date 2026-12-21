// 日次の枠はサーバー集計。料金はこの通話についての端末内の概算だけを表示する。
export function createDailyUsage(document, $) {
  const bars = $("quotaBars"), live = $("liveQuota"), alert = $("quotaAlert");
  let daily, timeRow, warnings, previous;
  function row(name, value, max, unit) {
    const group = document.createElement("div");
    const label = document.createElement("label");
    const amount = document.createElement("span");
    label.append(name,amount);
    const progress = document.createElement("progress");
    progress.setAttribute("aria-label",name);
    progress.hidden = !(max > 0);
    if (max > 0) progress.max = max;
    group.append(label,progress);
    bars.append(group);
    function update(n, text) {
      const ratio = max > 0 ? n/max : 0;
      if (max > 0) progress.value = Math.min(n,max);
      group.className = ratio >= 1 ? "full" : ratio >= .8 ? "near" : "";
      amount.textContent = text ?? (max > 0 ? n+" / "+max+" "+unit : n+" "+unit+"（上限なし）");
      return ratio;
    }
    if (unit === "回") {
      const ratio = update(value);
      if (ratio >= .8) warnings.push(name + (ratio >= 1 ? "は上限に到達" : "は残り"+(max-value)+"回"));
    }
    return update;
  }
  function render(limits) {
    daily = limits;
    previous = undefined;
    timeRow = null;
    warnings = [];
    bars.replaceChildren();
    live.hidden = true;
    alert.textContent = "";
    const title = $("quotaTitle"), text = $("limitText");
    title.textContent = "今日の利用状況";
    if (!daily?.enabled || daily.unavailable) {
      text.textContent = daily?.unavailable ? "利用記録を確認できません。復旧まで新しい会話・再接続・日記などの AI 処理は開始できません。"
        : daily ? "1日の上限は働いていません（利用記録の D1 が未設定）" : "利用状況を取得できません。「更新」で再確認してください。";
      return;
    }
    title.textContent += daily.scope === "global" ? "（全員合計）" : "（あなた）";
    const mins = Math.floor(daily.usedSeconds/60);
    text.textContent = (daily.day ? daily.day+" ・ " : "")+"集計済み "+mins+
      (daily.maxMinutes > 0 ? " / "+daily.maxMinutes : "")+" 分";
    timeRow = row("通話時間",daily.usedSeconds,daily.maxMinutes*60,"秒");
    row("会話",daily.usedSessions,daily.maxSessions,"回");
    if (daily.usedAI != null) row("履歴AI・日記",daily.usedAI,daily.maxAI,"回");
  }
  function tick(deadline, now) {
    if (!timeRow) return;
    const total = daily.maxMinutes*60;
    const left = total > 0 ? Math.max(0,deadline ? Math.ceil((deadline-now)/1000)
      : daily.remainingSeconds ?? total-daily.usedSeconds) : null;
    if (previous === left) return;
    previous = left;
    const notes = [...warnings];
    if (left == null) timeRow(daily.usedSeconds);
    else {
      const duration = Math.floor(left/60)+"分"+String(left%60).padStart(2,"0")+"秒";
      const ratio = timeRow(total-left, "残り "+duration);
      if (ratio >= .8) notes.unshift(left ? "通話時間の残りは20%以下" : "通話時間は上限に到達");
      live.hidden = false;
      live.textContent = (daily.scope === "global" ? "全員" : "今日")+" 残り "+duration;
      live.classList.toggle("near",ratio >= .8);
    }
    if (daily.blocked && !notes.length) notes.push(daily.blocked);
    const message = notes.join("。");
    if (alert.textContent !== message) alert.textContent = message;
  }
  return {render,tick};
}
