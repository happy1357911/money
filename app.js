// 神奇公司｜記帳 App（PWA）。資料在 CEO 的「記帳」Google 試算表，經 Apps Script 讀寫。
// 通行碼只存在這支手機的 localStorage，只放在 POST 內文（不進網址）。
'use strict';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LS = { cfg: 'money.cfg', data: 'money.data', queue: 'money.queue', last: 'money.last' };
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));
const EMPTY = { tx: [], accounts: [], categories: [], recurring: [], at: 0 };

let cfg = load(LS.cfg, { url: '', token: '', saveGoal: 20, demo: false });

// 佇列與快取依「資料來源」分開（審查 P1）：範例模式不會吃掉真的待上傳紀錄；換試算表網址時，原本沒上傳的留在原來的帳本。
const srcId = u => { let h = 7; for (const c of String(u || '')) h = (h * 31 + c.charCodeAt(0)) | 0; return (h >>> 0).toString(36); };
const QK = () => LS.queue + '.' + (cfg.demo ? 'demo' : srcId(cfg.url));
const DK = () => LS.data + '.' + (cfg.demo ? 'demo' : srcId(cfg.url));
const FK = () => QK() + '.failed';  // 試算表不收的紀錄：留在手機，看得到內容和原因
(function migrate() {  // 舊版只有一份佇列／快取：歸給目前設定的試算表
  if (cfg.demo || !cfg.url) return;
  for (const [old, k] of [[LS.queue, QK()], [LS.data, DK()]]) {
    const v = localStorage.getItem(old);
    if (v === null) continue;
    if (localStorage.getItem(k) === null) localStorage.setItem(k, v);
    localStorage.removeItem(old);
  }
})();
let flushing = false, again = false;

let data = load(DK(), EMPTY);
let stack = [];

// ---------- 工具 ----------
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => ymd(new Date());
const normDate = v => { const m = String(v || '').match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/); return m ? `${m[1]}-${pad(m[2])}-${pad(m[3])}` : ''; };
const shortDate = s => { const [, m, d] = s.split('-'); return `${+m}/${+d}`; };
const money = n => (n < 0 ? '-' : '') + '$' + Math.round(Math.abs(n)).toLocaleString();
const monthOf = s => s.slice(0, 7);
const addMonth = (ym, k) => { const [y, m] = ym.split('-').map(Number); const d = new Date(y, m - 1 + k, 1); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; };
const daysIn = ym => { const [y, m] = ym.split('-').map(Number); return new Date(y, m, 0).getDate(); };

// ---------- 資料整理 ----------
const accounts = () => data.accounts.map(a => ({ name: String(a['帳戶名稱'] || '').trim(), type: a['類型'], open: parseFloat(a['期初餘額']) || 0 })).filter(a => a.name);
const categories = () => data.categories.map(c => ({ name: String(c['分類名稱'] || '').trim(), kind: c['收支'] === '收入' ? '收入' : '支出', icon: c['圖示'] || '•', budget: parseFloat(c['月預算']) || 0 })).filter(c => c.name);
const catIcon = n => (categories().find(c => c.name === n) || {}).icon || '•';
function txs() {
  const q = load(QK(), []).map(r => ({ ...r, pending: true }));
  return data.tx.map(r => ({
    date: normDate(r['日期']), type: r['類型'], amount: parseFloat(r['金額']) || 0, cat: String(r['分類'] || ''),
    acc: String(r['帳戶'] || ''), to: String(r['轉入帳戶'] || ''), note: String(r['備註'] || ''), id: String(r['紀錄ID'] || ''),
    src: r['來源'], made: r['建立時間'],
  })).concat(q).map((t, i) => ({ ...t, seq: i })).filter(t => t.date && t.amount > 0)
    .sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : b.seq - a.seq); // 同一天：後記的排前面
}

function balances(all) {
  const b = {};
  accounts().forEach(a => { b[a.name] = a.open; });
  all.forEach(t => {
    if (t.type === '支出') b[t.acc] = (b[t.acc] || 0) - t.amount;
    else if (t.type === '收入') b[t.acc] = (b[t.acc] || 0) + t.amount;
    else if (t.type === '轉帳') { b[t.acc] = (b[t.acc] || 0) - t.amount; b[t.to] = (b[t.to] || 0) + t.amount; }
  });
  return b;
}

function monthStats(all, ym) {
  const m = all.filter(t => monthOf(t.date) === ym);
  const out = m.filter(t => t.type === '支出'), inc = m.filter(t => t.type === '收入');
  const byCat = {};
  out.forEach(t => { byCat[t.cat] = (byCat[t.cat] || 0) + t.amount; });
  return { m, spend: out.reduce((s, t) => s + t.amount, 0), income: inc.reduce((s, t) => s + t.amount, 0), byCat };
}

function summary() {
  const all = txs(), t = today(), ym = monthOf(t);
  const budget = categories().filter(c => c.kind === '支出').reduce((s, c) => s + c.budget, 0);
  const st = monthStats(all, ym);
  const todaySpent = st.m.filter(x => x.type === '支出' && x.date === t).reduce((s, x) => s + x.amount, 0);
  const daysLeft = daysIn(ym) - new Date().getDate() + 1;
  const allowance = Math.max(0, (budget - (st.spend - todaySpent)) / daysLeft);
  const saveRate = st.income > 0 ? (st.income - st.spend) / st.income * 100 : 0;
  return { all, ym, budget, st, todaySpent, allowance, saveRate, left: budget - st.spend };
}

function upcoming() {
  const now = new Date(), ym = monthOf(today()), list = [];
  data.recurring.forEach(r => {
    if (String(r['啟用']).trim() !== '是') return;
    const day = Math.max(1, Math.floor(+r['每月幾號'] || 1));
    const posted = String(r['上次入帳月份']).slice(0, 7) === ym;
    const target = posted ? addMonth(ym, 1) : ym;
    const due = new Date(+target.slice(0, 4), +target.slice(5) - 1, Math.min(day, daysIn(target)));
    const days = Math.round((due - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 864e5);
    if (days >= 0 && days <= 10) list.push({ name: r['名稱'], amount: +r['金額'] || 0, date: ymd(due), days });
  });
  return list.sort((a, b) => a.days - b.days);
}

// ---------- 圓環 ----------
function ringsSVG(vals) {
  const R = [62, 46, 30], W = 14, C = ['var(--green)', 'var(--cyan)', '#ffd60a'];
  return `<svg class="rings" viewBox="0 0 150 150">${R.map((r, i) => {
    const len = 2 * Math.PI * r, p = Math.max(0, Math.min(vals[i], 1));
    return `<circle class="bgc" cx="75" cy="75" r="${r}" stroke="${C[i]}" stroke-width="${W}"/>
      <circle class="fg" cx="75" cy="75" r="${r}" stroke="${C[i]}" stroke-width="${W}" stroke-dasharray="${len}" stroke-dashoffset="${len}" data-to="${len * (1 - p)}"/>`;
  }).join('')}</svg>`;
}
const animateRings = () => requestAnimationFrame(() => requestAnimationFrame(() =>
  document.querySelectorAll('.rings .fg').forEach(c => { c.style.strokeDashoffset = c.dataset.to; })));

// ---------- 畫面 ----------
function setHeader(title, back) { $('#title').textContent = title; $('#back').classList.toggle('hidden', !back); }
function go(fn, ...args) { stack.push([fn, args]); fn(...args); window.scrollTo(0, 0); }
function back() { stack.pop(); const [fn, args] = stack[stack.length - 1] || [home, []]; fn(...args); }

function home() {
  setHeader('記帳', false);
  $('#fab').classList.remove('hidden');
  if (!cfg.demo && (!cfg.url || !cfg.token)) {
    $('#view').innerHTML = `<div class="card"><p>第一次使用：請到右上角「設定」貼上試算表網址和通行碼。</p>
      <button class="btn sec2" id="demoBtn">先用範例資料看看</button></div>`;
    $('#demoBtn').onclick = () => { cfg.demo = true; save(LS.cfg, cfg); refresh(); };
    return;
  }
  const s = summary(), q = load(QK(), []).length, bal = balances(s.all), up = upcoming();
  const noBudget = s.budget <= 0;
  $('#view').innerHTML = `
    <div class="card rings-card" id="ringCard">${ringsSVG([noBudget ? 0 : s.left / s.budget, s.allowance > 0 ? 1 - s.todaySpent / s.allowance : 0, s.saveRate / cfg.saveGoal])}
      <div class="legend">
        <div class="c-green"><b>本月預算剩</b><span>${noBudget ? '未設定' : money(s.left)}</span></div>
        <div class="c-cyan"><b>今天還能花</b><span>${money(Math.max(0, s.allowance - s.todaySpent))}</span></div>
        <div style="color:#ffd60a"><b>本月存下</b><span>${Math.round(s.saveRate)}%</span><small> /${cfg.saveGoal}%</small></div>
      </div></div>
    ${cfg.demo ? '<div class="note">目前是範例資料。到「設定」接上你的試算表就會換成真的紀錄。</div>' : ''}
    ${noBudget ? '<button class="note link" id="setBudget">還沒設定預算，點這裡設定 ›</button>' : ''}
    ${q ? `<div class="note">有 ${q} 筆還沒上傳（沒網路時先存在手機），連上網路會自動補傳。</div>` : ''}
    <div class="kpi"><div class="stat"><b>本月支出</b><span>${money(s.st.spend)}</span></div><div class="stat"><b>本月收入</b><span>${money(s.st.income)}</span></div></div>
    ${up.length ? `<div class="sec">即將扣款</div><div class="list">${up.map(u => `<div class="row"><div class="main"><div class="name">${esc(u.name)}</div>
      <div class="meta">${shortDate(u.date)}・${u.days === 0 ? '今天' : u.days + ' 天後'}</div></div><div class="amt out">${money(u.amount)}</div></div>`).join('')}</div>` : ''}
    ${failedList(r => `${r.date}・${r.type} ${money(r.amount)}・${r.category || ''}・${r.account}${r.toAccount ? ' → ' + r.toAccount : ''}${r.note ? '・' + r.note : ''}`)}
    <div class="sec">最近</div>${txList(s.all.slice(0, 15), '還沒有紀錄，按右下角＋開始。')}
    <div class="sec">帳戶</div><div class="list">${accounts().map(a => `<div class="row"><div class="main"><div class="name">${esc(a.name)}</div>
      <div class="meta">${esc(a.type || '')}</div></div><div class="amt ${bal[a.name] < 0 ? 'out' : ''}">${money(bal[a.name] || 0)}</div></div>`).join('') || '<div class="empty">試算表的「帳戶」還沒有帳戶</div>'}</div>
    <p class="empty">${data.at ? '資料更新於 ' + new Date(data.at).toLocaleString() : ''}</p>`;
  bindTx();
  bindFailed();
  $('#ringCard').onclick = () => go(budgetForm);
  if ($('#setBudget')) $('#setBudget').onclick = () => go(budgetForm);
  animateRings();
}

// 每個支出分類的月預算；存回試算表「分類」的「月預算」欄。
function budgetForm() {
  setHeader('每月預算', true);
  $('#fab').classList.add('hidden');
  const cats = categories().filter(c => c.kind === '支出');
  const spent = monthStats(txs(), monthOf(today())).byCat;
  if (!cats.length) { $('#view').innerHTML = '<div class="card">試算表「分類」還沒有支出分類。</div>'; return; }
  $('#view').innerHTML = `<form id="b">
    <div class="card"><b>每月總預算</b><span class="amt" id="bTotal" style="float:right"></span>
      <div class="meta" style="margin-top:4px">填 0 表示這個分類不設預算。下面小字是這個月已經花的。</div></div>
    <div class="list">${cats.map((c, i) => `<div class="row"><div class="thumb">${esc(c.icon)}</div><div class="main">
      <div class="name">${esc(c.name)}</div><div class="meta">本月已花 ${money(spent[c.name] || 0)}</div></div>
      <input class="bud" name="b${i}" type="number" inputmode="numeric" min="0" max="10000000" step="1" value="${c.budget || ''}" placeholder="0"></div>`).join('')}</div>
    <button class="btn">儲存</button></form>`;
  const total = () => { $('#bTotal').textContent = money(cats.reduce((s, c, i) => s + (Math.max(0, +$(`#b [name=b${i}]`).value) || 0), 0)); };
  total();
  $('#b').oninput = total;
  $('#b').onsubmit = async ev => {
    ev.preventDefault();
    const budgets = cats.map((c, i) => ({ name: c.name, budget: Math.round(+$(`#b [name=b${i}]`).value || 0) }));
    if (budgets.some(x => !(x.budget >= 0 && x.budget <= 1e7))) return toast('預算要在 0 到 10,000,000 之間');
    const btn = $('#b .btn'); btn.disabled = true;
    try {
      if (cfg.demo) {
        budgets.forEach(x => { const r = data.categories.find(c => String(c['分類名稱']).trim() === x.name); if (r) r['月預算'] = x.budget; });
        save(DK(), data);
      } else { await api({ action: 'budget', budgets }); await refresh(true); }
      toast('預算已更新'); back();
    } catch (e) {
      btn.disabled = false;
      toast(e.message === 'unknown_action' ? '試算表的程式還是舊版，要更新部署' : e.message === 'unauthorized' ? '通行碼不對，請到設定檢查' : '沒存成功（要有網路）：' + e.message);
    }
  };
}

function canDelete(t) {
  if (t.pending) return true;
  return t.src === '手動' && t.id && (cfg.demo || Date.now() - new Date(t.made).getTime() < 864e5);
}
function txList(list, empty) {
  if (!list.length) return `<div class="list"><div class="empty">${esc(empty)}</div></div>`;
  return `<div class="list">${list.map((t, i) => {
    const cls = t.type === '支出' ? 'out' : t.type === '收入' ? 'in' : 'tr';
    const title = t.type === '轉帳' ? `${esc(t.acc)} → ${esc(t.to)}` : esc(t.cat);
    return `<div class="row" data-i="${i}"><div class="thumb">${t.type === '轉帳' ? '🔁' : esc(catIcon(t.cat))}</div><div class="main">
      <div class="name">${title}${t.pending ? '<span class="tag pending">待上傳</span>' : ''}${t.src === '固定' ? '<span class="tag">固定</span>' : ''}</div>
      <div class="meta">${shortDate(t.date)}・${t.type === '轉帳' ? '轉帳' : esc(t.acc)}${t.note ? '・' + esc(t.note) : ''}</div></div>
      <div class="amt ${cls}">${t.type === '支出' ? '-' : t.type === '收入' ? '+' : ''}${money(t.amount)}</div>
      ${canDelete(t) ? `<button class="del hidden" data-del="${i}">刪除</button>` : ''}</div>`;
  }).join('')}</div>`;
}
let shown = [];
function bindTx() {
  shown = summary().all.slice(0, 15);
  document.querySelectorAll('.row[data-i]').forEach(el => el.onclick = ev => {
    const b = el.querySelector('.del');
    if (!b) return;
    if (ev.target === b) return removeTx(shown[+b.dataset.del]);
    b.classList.toggle('hidden');
  });
}

async function removeTx(t) {
  if (t.pending) { save(QK(), load(QK(), []).filter(x => x.qid !== t.qid)); toast('已刪除'); return rerender(); }
  if (cfg.demo) { data.tx = data.tx.filter(x => x['紀錄ID'] !== t.id); save(DK(), data); toast('已刪除'); return rerender(); }
  try { await api({ action: 'remove', id: t.id }); toast('已刪除'); await refresh(true); }
  catch (e) { toast(e.message === 'too_old' ? '超過 24 小時，請到試算表改' : '刪除失敗：' + e.message); }
}

function addForm() {
  setHeader('記一筆', true);
  $('#fab').classList.add('hidden');
  const last = load(LS.last, {});
  let type = '支出', cat = '', acc = last.acc || (accounts()[0] || {}).name || '', to = '';
  // 常用：最近 30 筆裡最常出現的「分類＋帳戶＋金額」
  const freq = {};
  txs().slice(0, 30).filter(t => t.type === '支出').forEach(t => { const k = [t.cat, t.acc, t.amount].join('|'); freq[k] = (freq[k] || 0) + 1; });
  const chips = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k]) => k.split('|'));
  const draw = () => {
    const cats = categories().filter(c => c.kind === type);
    if (!cats.find(c => c.name === cat)) cat = (cats[0] || {}).name || '';
    $('#view').innerHTML = `<form id="f">
      <div class="seg">${['支出', '收入', '轉帳'].map(x => `<button type="button" data-t="${x}" class="${x === type ? 'on' : ''}">${x}</button>`).join('')}</div>
      <input class="amount-in" name="amount" type="number" inputmode="decimal" step="any" min="0" max="10000000" placeholder="0" required>
      ${type === '支出' && chips.length ? `<label>常用（點一下直接記）</label><div class="chips">${chips.map((c, i) => `<button type="button" data-chip="${i}">${esc(catIcon(c[0]))} ${esc(c[0])} ${money(+c[2])}</button>`).join('')}</div>` : ''}
      ${type === '轉帳' ? '' : `<label>分類</label><div class="cats">${cats.map(c => `<button type="button" data-c="${esc(c.name)}" class="${c.name === cat ? 'on' : ''}"><span class="e">${esc(c.icon)}</span>${esc(c.name)}</button>`).join('')}</div>`}
      <label>${type === '轉帳' ? '從帳戶' : '帳戶'}</label><select name="acc">${accounts().map(a => `<option${a.name === acc ? ' selected' : ''}>${esc(a.name)}</option>`).join('')}</select>
      ${type === '轉帳' ? `<label>轉到</label><select name="to">${accounts().filter(a => a.name !== acc).map(a => `<option${a.name === to ? ' selected' : ''}>${esc(a.name)}</option>`).join('')}</select>` : ''}
      <label>日期</label><input type="date" name="date" value="${today()}" required>
      <label>備註</label><input name="note" maxlength="200" placeholder="選填">
      <button class="btn">儲存</button></form>`;
    $('#f [name=amount]').focus();
    document.querySelectorAll('[data-t]').forEach(b => b.onclick = () => { type = b.dataset.t; draw(); });
    document.querySelectorAll('[data-c]').forEach(b => b.onclick = () => { cat = b.dataset.c; document.querySelectorAll('[data-c]').forEach(x => x.classList.toggle('on', x === b)); });
    document.querySelectorAll('[data-chip]').forEach(b => b.onclick = () => { const c = chips[+b.dataset.chip]; submit({ type: '支出', category: c[0], account: c[1], amount: +c[2], date: today(), note: '' }); });
    $('#f [name=acc]').onchange = e => { acc = e.target.value; if (type === '轉帳') draw(); };
    $('#f').onsubmit = ev => {
      ev.preventDefault();
      const f = Object.fromEntries(new FormData(ev.target));
      if (!(+f.amount > 0)) return toast('請輸入金額');
      if (type !== '轉帳' && !cat) return toast('請選分類');
      if (type === '轉帳' && !f.to) return toast('至少要兩個帳戶才能轉帳');
      submit({ type, category: type === '轉帳' ? '' : cat, account: f.acc, toAccount: f.to || '', amount: +f.amount, date: f.date, note: f.note.trim() });
    };
  };
  draw();
}

async function submit(rec) {
  rec.qid = Date.now() + Math.random();
  const q = load(QK(), []); q.push(rec); save(QK(), q);
  save(LS.last, { acc: rec.account });
  toast(`已記：${rec.type} ${money(rec.amount)}`);
  stack = []; go(home);
  await flush();
}

function stats(ym) {
  ym = ym || monthOf(today());
  setHeader('分析', true);
  $('#fab').classList.add('hidden');
  const all = txs(), cur = monthStats(all, ym), prev = monthStats(all, addMonth(ym, -1));
  const cats = categories().filter(c => c.kind === '支出');
  const rows = Object.keys({ ...cur.byCat, ...Object.fromEntries(cats.filter(c => c.budget).map(c => [c.name, 0])) })
    .map(n => ({ n, v: cur.byCat[n] || 0, p: prev.byCat[n] || 0, b: (cats.find(c => c.name === n) || {}).budget || 0 }))
    .sort((a, b) => b.v - a.v);
  const isNow = ym === monthOf(today());
  const days = isNow ? new Date().getDate() : daysIn(ym);
  // 文字月報（規則產生；AI 月報等 API 恢復後接）
  const notes = [];
  if (cur.spend) {
    const top = rows[0];
    notes.push(`花最多的是「${top.n}」${money(top.v)}，佔 ${Math.round(top.v / cur.spend * 100)}%。`);
    if (prev.spend) { const d = (cur.spend - prev.spend) / prev.spend * 100; notes.push(`總支出比上個月${d >= 0 ? '多' : '少'} ${Math.abs(Math.round(d))}%${isNow ? '（本月還沒結束）' : ''}。`); }
    notes.push(`平均每天花 ${money(cur.spend / days)}。`);
    const over = rows.filter(r => r.b && r.v > r.b).map(r => r.n);
    if (over.length) notes.push(`超過預算：${over.join('、')}。`);
    const up = rows.filter(r => r.p && r.v > r.p * 1.3 && r.v - r.p > 300).map(r => r.n);
    if (up.length) notes.push(`比上月明顯增加：${up.join('、')}。`);
  } else notes.push('這個月還沒有支出紀錄。');
  const six = [...Array(6)].map((_, i) => addMonth(ym, i - 5)).map(m => ({ m, v: monthStats(all, m).spend }));
  const max = Math.max(1, ...six.map(x => x.v));
  $('#view').innerHTML = `
    <div class="mnav"><button id="pm">‹</button><b>${ym.replace('-', ' 年 ')} 月</b><button id="nm"${isNow ? ' disabled' : ''}>›</button></div>
    <div class="kpi"><div class="stat"><b>支出</b><span>${money(cur.spend)}</span></div><div class="stat"><b>收入</b><span>${money(cur.income)}</span></div></div>
    <div class="card">${notes.map(n => `<div style="margin:4px 0">・${esc(n)}</div>`).join('')}</div>
    <div class="sec">各分類 <button class="link" id="editB">改預算 ›</button></div><div class="list">${rows.map(r => `<div class="row"><div class="thumb">${esc(catIcon(r.n))}</div><div class="main">
      <div class="name">${esc(r.n)} <span class="amt" style="float:right">${money(r.v)}</span></div>
      <div class="meta">${r.b ? `預算 ${money(r.b)}` : '沒設預算'}${r.p ? `・上月 ${money(r.p)}` : ''}</div>
      ${r.b ? `<div class="bar"><i class="${r.v > r.b ? 'over' : ''}" style="width:${Math.min(100, r.v / r.b * 100)}%"></i></div>` : ''}</div></div>`).join('') || '<div class="empty">沒有資料</div>'}</div>
    <div class="sec">近 6 個月支出</div><div class="card"><div class="cols">${six.map(x => `<div><i style="height:${Math.round(x.v / max * 80)}px"></i>${+x.m.slice(5)}月</div>`).join('')}</div></div>`;
  $('#editB').onclick = () => go(budgetForm);
  $('#pm').onclick = () => { stack[stack.length - 1] = [stats, [addMonth(ym, -1)]]; stats(addMonth(ym, -1)); };
  $('#nm').onclick = () => { if (!isNow) { stack[stack.length - 1] = [stats, [addMonth(ym, 1)]]; stats(addMonth(ym, 1)); } };
}

function settings() {
  setHeader('設定', true);
  $('#fab').classList.add('hidden');
  $('#view').innerHTML = `<form id="s">
    <label>試算表網址（Apps Script 部署網址）</label><input name="url" value="${esc(cfg.url)}" placeholder="https://script.google.com/macros/s/.../exec" autocomplete="off">
    <label>通行碼</label><input name="token" type="password" value="${esc(cfg.token)}" autocomplete="off">
    <label>每月存錢目標（收入的 %）</label><input name="saveGoal" type="number" min="1" max="100" value="${cfg.saveGoal}">
    <button class="btn">儲存並重新整理</button>
    <button type="button" class="btn sec2" id="budT">設定每月預算</button>
    <button type="button" class="btn sec2" id="demoT">${cfg.demo ? '關閉範例資料' : '用範例資料看看'}</button></form>
    <p class="empty">通行碼只存在這支手機。預算可以在 App 裡改（點首頁圓環）；帳戶、分類、固定支出請直接在試算表改。<br>圓環：綠＝本月預算還剩多少、藍＝今天還能花多少（剩餘預算平均到剩下的天數）、黃＝本月存下收入的幾 %。</p>`;
  $('#s').onsubmit = ev => {
    ev.preventDefault();
    const f = Object.fromEntries(new FormData(ev.target)), url = f.url.trim();
    if (url && !/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(url)) return toast('網址格式不對，要是 script.google.com/macros/s/…/exec');
    const oldQ = load(QK(), []).length;
    cfg = { ...cfg, url, token: f.token.trim(), saveGoal: +f.saveGoal || 20 };
    if (url && cfg.token) cfg.demo = false;
    data = load(DK(), EMPTY);
    if (oldQ && load(QK(), []).length === 0) toast(`原本的試算表還有 ${oldQ} 筆沒上傳，改回原網址就會補傳`);
    save(LS.cfg, cfg); stack = []; refresh();
  };
  $('#budT').onclick = () => go(budgetForm);
  $('#demoT').onclick = () => { cfg.demo = !cfg.demo; save(LS.cfg, cfg); data = load(DK(), EMPTY); stack = []; refresh(); };
}

// ---------- 連線 ----------
async function api(body, t = cfg) {  // t：指定送到哪個試算表（補傳時固定用開始那一刻的設定）
  const r = await fetch(t.url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ ...body, token: t.token }) });
  const j = await r.json();
  if (!j.ok) throw new Error(j.error || 'error');
  return j;
}

// 試算表明確不收的那一筆：先存進「沒有上傳成功」，再移出待上傳，不會直接消失。
function reject(qk, rec, why) {
  const fk = qk + '.failed';
  save(fk, load(fk, []).filter(x => x.qid !== rec.qid).concat({ ...rec, why }));
  save(qk, load(qk, []).filter(x => x.qid !== rec.qid));
}
function failedList(describe) {
  const list = load(FK(), []);
  if (!list.length) return '';
  return `<div class="sec">沒有上傳成功</div><div class="list">${list.map((r, i) => `<div class="row"><div class="main">
    <div class="name" style="white-space:normal">${esc(describe(r))}</div><div class="meta" style="white-space:normal">${esc(r.why)}。修好後請重新記一次。</div></div>
    <button class="del" data-failed="${i}">刪除</button></div>`).join('')}</div>`;
}
function bindFailed() {
  document.querySelectorAll('[data-failed]').forEach(b => b.onclick = () => {
    if (!confirm('刪除這筆沒有上傳成功的紀錄？刪掉就找不回來。')) return;
    save(FK(), load(FK(), []).filter((_, i) => i !== +b.dataset.failed));
    rerender();
  });
}

async function flush() {
  if (flushing) { again = true; return; }  // 上傳中又有新的：這輪傳完接著傳
  flushing = true;
  try { do { again = false; await flush_(); } while (again); } finally { flushing = false; }
}

async function flush_() {
  const qk = QK(), dk = DK(), tgt = { url: cfg.url, token: cfg.token }, demo = cfg.demo;
  if (demo) {
    load(qk, []).forEach(r => data.tx.push({ '日期': r.date, '類型': r.type, '金額': r.amount, '分類': r.category, '帳戶': r.account, '轉入帳戶': r.toAccount || '', '備註': r.note, '紀錄ID': String(r.qid).replace('.', '').slice(0, 10), '來源': '手動', '建立時間': new Date().toISOString() }));
    save(qk, []); save(dk, data); rerender(); return;
  }
  if (!tgt.url) return;
  for (const rec of load(qk, [])) {
    try { await api({ action: 'add', record: rec, rid: 'q' + String(rec.qid).replace(/[^\d]/g, '') }, tgt); } catch (e) {
      if (e.message === 'unauthorized') { toast('通行碼不對，請到設定檢查'); return; }
      if (e.message === 'invalid') { reject(qk, rec, '試算表不收這筆：帳戶、分類、金額或日期不對（可能改名或刪掉了）'); toast('有一筆沒有上傳成功，內容留在首頁'); rerender(); continue; }
      return; // 沒網路：留著下次補傳
    }
    save(qk, load(qk, []).filter(x => x.qid !== rec.qid));
  }
  if (QK() === qk) await refresh(true);  // 設定沒換才重新整理畫面
}

async function refresh(quiet) {
  if (cfg.demo) { if (!data.demo) data = demoData(); rerender(); return; }
  if (data.demo) data = { ...EMPTY };
  rerender();
  if (!cfg.url || !cfg.token) return;
  const rk = DK(), rt = { url: cfg.url, token: cfg.token };  // 這次更新固定用開始時的帳本
  try {
    let posted = 0;
    try { posted = (await api({ action: 'settle' }, rt)).posted || 0; } catch (e) { if (e.message !== 'unknown_action') throw e; }
    const j = await api({ action: 'data' }, rt);
    if (DK() !== rk) return;  // 等待期間換了帳本：丟掉這次結果
    data = { tx: j.tx, accounts: j.accounts, categories: j.categories, recurring: j.recurring, at: Date.now() };
    save(rk, data); rerender();
    if (posted || j.posted) toast(`已自動記入 ${posted || j.posted} 筆固定支出`);
    else if (!quiet) toast('已更新');
  } catch (e) { toast(e.message === 'unauthorized' ? '通行碼不對，請到設定檢查' : e.message === 'no_sheet' ? '試算表還沒執行 setup' : '連不上，先顯示上次的資料'); }
}

function rerender() { const [fn, args] = stack[stack.length - 1] || [home, []]; if (fn !== addForm && fn !== settings && fn !== budgetForm) fn(...args); }
let tt; function toast(m) { const t = $('#toast'); t.textContent = m; t.classList.remove('hidden'); clearTimeout(tt); tt = setTimeout(() => t.classList.add('hidden'), 2500); }

function demoData() {
  const C = [['餐飲', '🍱', 6000], ['交通', '🚇', 1500], ['購物', '🛍️', 2000], ['娛樂', '🎮', 1500], ['帳單', '🧾', 1000], ['學習', '📚', 1000]];
  const categories = C.map(c => ({ '分類名稱': c[0], '收支': '支出', '圖示': c[1], '月預算': c[2] })).concat([{ '分類名稱': '薪水', '收支': '收入', '圖示': '💰', '月預算': 0 }]);
  const accounts = [['現金', '現金', 3000], ['銀行', '銀行', 40000], ['信用卡', '信用卡', 0], ['悠遊卡', '電子票證', 500]].map(a => ({ '帳戶名稱': a[0], '類型': a[1], '期初餘額': a[2] }));
  const tx = [], now = new Date();
  let n = 0;
  for (let i = 60; i >= 0; i--) {
    const d = new Date(now); d.setDate(now.getDate() - i); const s = ymd(d);
    tx.push({ '日期': s, '類型': '支出', '金額': [85, 120, 150, 95][i % 4], '分類': '餐飲', '帳戶': i % 3 ? '現金' : '信用卡', '備註': i % 4 === 1 ? '午餐' : '', '紀錄ID': 'd' + n++, '來源': '手動' });
    if (i % 2 === 0) tx.push({ '日期': s, '類型': '支出', '金額': 30, '分類': '交通', '帳戶': '悠遊卡', '備註': '', '紀錄ID': 'd' + n++, '來源': '手動' });
    if (i % 9 === 3) tx.push({ '日期': s, '類型': '支出', '金額': 890, '分類': '購物', '帳戶': '信用卡', '備註': '', '紀錄ID': 'd' + n++, '來源': '手動' });
    if (i % 12 === 5) tx.push({ '日期': s, '類型': '支出', '金額': 320, '分類': '娛樂', '帳戶': '現金', '備註': '電影', '紀錄ID': 'd' + n++, '來源': '手動' });
    if (d.getDate() === 5) tx.push({ '日期': s, '類型': '支出', '金額': 499, '分類': '帳單', '帳戶': '銀行', '備註': '手機月租', '紀錄ID': 'd' + n++, '來源': '固定' });
    if (d.getDate() === 1) tx.push({ '日期': s, '類型': '收入', '金額': 32000, '分類': '薪水', '帳戶': '銀行', '備註': '', '紀錄ID': 'd' + n++, '來源': '手動' });
  }
  const recurring = [{ '名稱': '手機月租', '金額': 499, '分類': '帳單', '帳戶': '銀行', '每月幾號': 5, '啟用': '是', '上次入帳月份': now.getDate() >= 5 ? monthOf(today()) : '' },
    { '名稱': '串流訂閱', '金額': 390, '分類': '娛樂', '帳戶': '信用卡', '每月幾號': Math.min(28, now.getDate() + 3), '啟用': '是', '上次入帳月份': '' }];
  return { tx, accounts, categories, recurring, at: Date.now(), demo: true };
}

$('#back').onclick = back;
$('#settingsBtn').onclick = () => go(settings);
$('#statsBtn').onclick = () => go(stats);
$('#fab').onclick = () => go(addForm);
window.addEventListener('online', flush);
stack = [[home, []]];
refresh(true).then(flush);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
