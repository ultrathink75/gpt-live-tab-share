// 単価は 1 分あたりのセント。各期間の合算後に表示用の桁数に丸める。
export const rates = {audio:5,video:7,standby:2};
export const estimate = r => (r.audio*rates.audio+r.video*rates.video+r.standby*rates.standby)/6000;
const money = n => "$"+n.toFixed(3);
const time = s => Math.floor(s/60)+"分"+String(s%60).padStart(2,"0")+"秒";
const fields = ["seconds","audio","video","standby","sessions"];
const empty = day => ({day,seconds:0,audio:0,video:0,standby:0,sessions:0});
const unknown = r => r.seconds-r.audio-r.video-r.standby;

// 接続ごとに最大4時間分。長い停止区間は未測定のまま残し、利用通知の累計秒数で切る。
export function createModeMeter(boundary) {
  const modes = new Uint8Array(14400);
  let elapsed = 0;
  function add(ms,mode) {
    if (ms<=0) return;
    const from=Math.round(elapsed/1000);
    elapsed+=ms;
    if (ms<120000) modes.fill(mode==="audio"?1:mode==="video"?2:3,from,Math.round(elapsed/1000));
  }
  function snapshot(seconds) {
    const totals=[0,0,0,0,0,0];
    const end=Math.min(modes.length,Math.floor(seconds));
    for(let i=0;i<end;i++) if(modes[i]) totals[(i<(boundary??14400)?0:3)+modes[i]-1]++;
    return totals;
  }
  return {add,snapshot};
}

export function monthly(report) {
  const months=new Map();
  const [y,m]=report.today.split("-").map(Number);
  for(let i=0;i<12;i++) {
    const key=new Date(Date.UTC(y,m-1-i,1)).toISOString().slice(0,7);
    months.set(key,empty(key));
  }
  for(const row of report.days) {
    const total=months.get(row.day.slice(0,7));
    if(total) for(const field of fields) total[field]+=row[field];
  }
  return [...months.values()];
}

export function costCsv(rows) {
  const header="期間,会話回数,合計秒,音声秒,映像秒,待機秒,内訳不明秒,概算USD";
  return "\uFEFF"+[header,...rows.map(r=>[r.day,r.sessions,r.seconds,r.audio,r.video,r.standby,
    unknown(r),estimate(r).toFixed(6)].join(","))].join("\r\n")+"\r\n";
}

export function createCosts(browser,$,request,download,warn) {
  const panel=$("costPanel"), scope=$("costScope"), input=$("costBudget"), period=$("costPeriod");
  const status=$("costStatus"), alert=$("budgetAlert"), csv=$("costCsv"), chart=$("costChart");
  let user,key,budget,report,rows,sequence=0,announced="";
  const node=(tag,text)=>{
    const el=browser.document.createElement(tag);
    el.textContent=text;
    return el;
  };
  function render() {
    if (!report) return;
    const months=monthly(report), current=months[0], spent=estimate(current);
    const today=report.days.find(r=>r.day===report.today) ?? empty(report.today);
    $("costHeadline").textContent="今日 "+money(estimate(today))+"　今月 "+money(spent);
    $("costBreakdown").textContent="今月の音声 "+time(current.audio)+" ・ 映像 "+time(current.video)+" ・ 待機 "+time(current.standby)+
      (unknown(current) ? " ・ 内訳不明 "+time(unknown(current)) : "");
    const used=Math.round(spent*6000), limit=Math.round(budget*6000);
    const threshold=limit>0 && used>=limit ? 100 : limit>0 && used*5>=limit*4 ? 80 : 0;
    const message=threshold ? (scope.value==="global"?"全員合計":"あなた")+"の月間予算の"+threshold+"%に到達しました（"+money(spent)+" / $"+budget.toFixed(2)+"）。" : "";
    alert.textContent=message;
    const stamp=[key,current.day,budget,threshold].join("/");
    if (threshold && announced!==stamp) warn(message,12000);
    announced=stamp;
    $("budgetBar").hidden=!budget;
    if(budget) {
      $("budgetBar").max=budget;
      $("budgetBar").value=Math.min(budget,spent);
    }
    if (!panel.open) return;
    const selected=period.value;
    if (period.options[1]?.value!==current.day) {
      period.replaceChildren(new browser.Option("月別 · 直近12か月","months"),
        ...months.map(r=>new browser.Option("日別 · "+r.day,r.day)));
      period.value=selected==="months" ? selected : current.day;
    }
    rows=period.value==="months"?months:report.days.filter(r=>r.day.startsWith(period.value));
    const max=Math.max(.001,...rows.map(estimate));
    chart.replaceChildren();
    if (!rows.length) chart.textContent="この月の通話記録はありません。";
    for (const r of rows) {
      const line=node("div","");
      const label=node("strong",r.day);
      label.append(node("span",money(estimate(r))));
      const bar=node("progress","");
      bar.max=max;
      bar.value=estimate(r);
      bar.setAttribute("aria-label",r.day+" 概算 "+money(estimate(r)));
      line.append(label,bar,node("small",r.sessions+"回　音声 "+time(r.audio)+" ・ 映像 "+time(r.video)+" ・ 待機 "+time(r.standby)+
        (unknown(r)?" ・ 不明 "+time(unknown(r)):"")));
      chart.append(line);
    }
    csv.disabled=!rows.length;
  }
  async function refresh(force=false) {
    if(!user || (!force && !panel.open && !budget)) return;
    const seq=++sequence;
    status.textContent="集計中…";
    csv.disabled=true;
    try {
      const res=await request("/api/costs?scope="+scope.value+(panel.open?"":"&period=current"),{signal:AbortSignal.timeout(15000)});
      if (!res.ok) throw new Error();
      const data=await res.json();
      if (seq!==sequence) return;
      if(!data.db || data.userId!==user || data.scope!==scope.value) throw new Error();
      report=data;
      render();
      status.textContent=data.today+" 集計分まで";
    } catch {
      if(seq!==sequence) return;
      clear();
      if (budget) alert.textContent="月間予算を確認できません。料金を更新してください。";
      status.textContent="料金を取得できません。ログイン状態を確認して更新してください。";
    }
  }
  function clear() {
    sequence++;
    report=null;
    chart.replaceChildren();
    csv.disabled=true;
    $("costHeadline").textContent=$("costBreakdown").textContent=alert.textContent="";
    $("budgetBar").hidden=true;
  }
  function changeScope() {
    clear();
    key="coach-budget-v1:"+user+":"+scope.value;
    budget=0;
    try { budget=Number(browser.localStorage.getItem(key)) || 0; } catch { /* 保存不可 */ }
    input.value=budget ? String(budget) : "";
    void refresh();
  }
  function configure(cfg) {
    if (!cfg.db || !cfg.userId) return;
    user=cfg.userId;
    panel.hidden=false;
    scope.hidden=!cfg.admin;
    scope.value="user";
    try {
      if (cfg.admin && browser.localStorage.getItem("coach-cost-scope:"+user)==="global") scope.value="global";
    } catch { /* 初期表示は本人分 */ }
    changeScope();
  }
  scope.onchange=()=>{
    try { browser.localStorage.setItem("coach-cost-scope:"+user,scope.value); } catch { /* このページのみ */ }
    changeScope();
  };
  panel.addEventListener("toggle",()=>{if(panel.open) void refresh();});
  $("costRefresh").onclick=()=>refresh(true);
  period.onchange=render;
  input.onchange=()=>{
    if (!input.reportValidity()) return;
    budget=Number(input.value);
    try { browser.localStorage.setItem(key,String(budget)); }
    catch { status.textContent="予算はこのページを開いている間のみ有効です。"; }
    render();
  };
  csv.onclick=()=>download(new browser.Blob([costCsv(rows)],{type:"text/csv;charset=utf-8"}),
    "usage-"+scope.value+"-"+period.value+".csv");
  return {configure,refresh};
}
