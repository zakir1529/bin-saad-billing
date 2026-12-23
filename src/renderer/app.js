'use strict';
(function () {
  const M = window.Money; // the same money rules the program uses when it saves a bill
  const REVEAL_MS = 60000; // how long hidden figures stay visible after the eye is clicked

  const call = (method, ...args) => window.bridge.call(method, ...args);
  const fmt = M.fmt;
  const money = (n) => 'Rs. ' + fmt(n);
  const pad4 = (n) => String(n).padStart(4, '0');
  const p2 = (n) => String(n).padStart(2, '0');
  const esc = (s) => String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const $ = (sel) => document.querySelector(sel);
  const isCash = (m) => String(m).toLowerCase() === 'cash';

  function uuid() {
    const b = new Uint8Array(16);
    crypto.getRandomValues(b);
    return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  }
  function when(iso) {
    const d = new Date(iso);
    let h = d.getHours();
    const ap = h >= 12 ? 'PM' : 'AM';
    h = h % 12 || 12;
    return `${p2(d.getDate())}-${p2(d.getMonth() + 1)}-${d.getFullYear()} ${h}:${p2(d.getMinutes())} ${ap}`;
  }
  function dayLabel(key) {
    const [y, m, d] = key.split('-');
    return `${d}-${m}-${y}`;
  }
  function todayKey() {
    const d = new Date();
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  }
  function monthKey() {
    return todayKey().slice(0, 7);
  }
  function setPath(obj, path, value) {
    const parts = path.split('.');
    let o = obj;
    for (let i = 0; i < parts.length - 1; i++) o = o[parts[i]];
    o[parts[parts.length - 1]] = value;
  }

  const newBill = () => ({
    uid: uuid(), lines: [], discType: 'pct', discVal: '', credit: false,
    method: (S.settings && S.settings.paymentMethods[0]) || 'Cash', received: '', name: '', phone: '',
  });

  function freshLogin() {
    return { username: '', password: '', name: '', password2: '', error: '', mode: 'login', code: '', newCode: '', busy: false };
  }

  const S = {
    status: null, user: null, settings: null, suits: [],
    view: 'billing', search: '', group: 'All', bill: null, saving: false, done: null,
    ret: { text: '', list: null, summary: null, sel: null, find: '', found: null },
    bills: { text: '', from: '', to: '', state: '', list: null, sel: null, preview: null },
    prices: { q: '', all: [], open: {} },
    udhaar: { q: '', list: null, sel: null, detail: null, pay: null, busy: false },
    profit: { month: monthKey(), day: '', data: null },
    dash: null, ledger: null, sizeSel: {}, dd: null, mail: null,
    sales: { day: todayKey(), month: monthKey(), day_data: null, month_data: null, from: todayKey(), to: todayKey() },
    reveal: { on: false, today: null, timer: null, unlocked: false },
    pin: { pw: '', a: '', b: '' },
    showPw: {}, stock: { log: [] },
    form: null, newUser: { name: '', username: '', password: '' }, pw: { old: '', a: '', b: '' },
    printers: null, info: null, modal: null, toast: null, login: freshLogin(),
  };

  // ---------- small helpers ----------
  let toastTimer = null;
  function toast(msg, kind) {
    S.toast = { msg, kind: kind || 'ok' };
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { S.toast = null; render(); }, kind === 'error' ? 8000 : 3500);
    render();
  }
  async function safe(fn) {
    try {
      return await fn();
    } catch (e) {
      console.error('[safe]', e && e.stack ? e.stack : e);
      S.saving = false;
      toast(e && e.message ? e.message : String(e), 'error');
    }
  }

  // ---------- startup and login ----------
  async function boot() {
    if (!window.bridge) {
      document.getElementById('app').innerHTML = '<div class="login"><div class="box"><h1>Cannot start</h1><p class="muted">The program could not connect to its data. Please close it and open it again.</p></div></div>';
      return;
    }
    S.status = await call('status');
    if (S.status.user) await afterLogin(S.status.user);
    else render();
  }

  async function doSwitched(user) {
    clearTimeout(S.reveal.timer);
    S.reveal = { on: false, today: null, timer: null, unlocked: false };
    S.modal = null; S.showPw = {}; S.form = null; S.search = ''; S.group = 'All';
    await afterLogin(user);
    toast('Now using ' + user.name + '.');
  }
  async function afterLogin(user) {
    S.user = user;
    S.view = 'dashboard';
    S.settings = await call('getSettings');
    S.suits = await call('listSuits', {});
    S.bill = newBill();
    S.done = null;
    refreshInfo();
    render();
    go('dashboard');
  }

  async function refreshInfo() {
    try { S.info = await call('appInfo'); } catch (e) { S.info = null; }
    await pollUpdate();
    render();
  }
  setInterval(() => { if (S.user) refreshInfo(); }, 30000);

  async function reloadSuits() {
    S.suits = await call('listSuits', {});
    if (S.user && S.user.role === 'owner') S.prices.all = await call('listSuits', { includeInactive: true });
  }

  // ---------- billing logic (display only; the program re-checks everything when saving) ----------
  function billCalc() {
    const b = S.bill;
    const out = { ok: false, hint: '', t: null, rec: null, change: 0 };
    if (!b.lines.length) { out.hint = 'Tap a suit to start the bill.'; return out; }
    for (const l of b.lines) {
      if (l.qty > maxQty(l.suitId)) { out.hint = `Only ${maxQty(l.suitId)} of ${l.name} in stock.`; return out; }
    }
    try {
      out.t = M.computeTotals(b.lines.map((l) => ({ price: l.price, qty: l.qty })), { type: b.discType, value: b.discVal });
    } catch (e) { out.hint = e.message; return out; }
    if (out.t.total < 1) { out.hint = 'The total cannot be zero.'; return out; }
    if (S.user.role !== 'owner' && out.t.discount * 100 > out.t.subtotal * S.settings.discountLimitPct) {
      out.hint = `A discount above ${S.settings.discountLimitPct}% needs the owner.`; return out;
    }
    if (b.credit) {
      if (!b.name.trim()) { out.hint = 'Udhaar needs the customer name.'; return out; }
      if (b.phone.replace(/\D/g, '').length < 7) { out.hint = 'Udhaar needs the customer phone number.'; return out; }
      out.paid = b.received === '' ? 0 : Number(b.received);
      if (out.paid >= out.t.total) { out.hint = 'Paid now must be less than the total. For a full payment choose Paid in full.'; return out; }
      out.due = out.t.total - out.paid;
      out.ok = true;
      return out;
    }
    if (isCash(b.method)) {
      if (b.received === '') { out.hint = 'Enter the amount received.'; return out; }
      out.rec = Number(b.received);
      if (out.rec < out.t.total) { out.hint = `Received is ${money(out.t.total - out.rec)} short.`; return out; }
      out.change = out.rec - out.t.total;
    }
    out.ok = true;
    return out;
  }

  // How many of a suit can still be sold. Suits that are not being counted have no limit.
  const stockOf = (s) => (s && s.stock !== null && s.stock !== undefined ? s.stock : null);
  function maxQty(suitId) {
    const st = stockOf(S.suits.find((x) => x.id === suitId));
    return st === null ? M.MAX_QTY : Math.min(M.MAX_QTY, st);
  }
  function addSuit(id) {
    const s = S.suits.find((x) => x.id === id);
    if (!s) return;
    const st = stockOf(s);
    const line = S.bill.lines.find((l) => l.suitId === id);
    if (st === 0) { toast(`${s.name} is out of stock.`, 'error'); return; }
    if (line) {
      if (line.qty < maxQty(id)) line.qty += 1;
      else if (st !== null) { toast(`Only ${st} of ${s.name} in stock.`, 'error'); return; }
    } else S.bill.lines.push({ suitId: s.id, name: s.name, price: s.price, qty: 1 });
    render();
  }

  async function saveBill(print) {
    if (S.saving) return;
    const calc = billCalc();
    if (!calc.ok) { toast(calc.hint || 'The bill is not complete.', 'error'); return; }
    const b = S.bill;
    S.saving = true;
    render();
    let result;
    try {
      result = await call('createBill', {
        uid: b.uid,
        lines: b.lines.map((l) => ({ suitId: l.suitId, qty: l.qty })),
        discount: { type: b.discType, value: b.discVal === '' ? 0 : Number(b.discVal) },
        method: b.method,
        credit: !!b.credit,
        received: b.credit ? (b.received === '' ? '' : Number(b.received)) : (isCash(b.method) ? Number(b.received) : ''),
        customerName: b.name,
        customerPhone: b.phone,
      });
    } catch (e) {
      S.saving = false;
      toast(e.message, 'error');
      return;
    }
    S.saving = false;
    S.bill = newBill();
    S.search = '';
    S.done = { bill: result.bill, print: print ? 'printing' : 'skipped', error: '' };
    try { S.suits = await call('listSuits', {}); } catch (e) { /* the counts refresh next time */ }
    render();
    if (print) await doPrint(result.bill.id);
    refreshInfo();
  }

  async function doPrint(id) {
    if (S.done) { S.done.print = 'printing'; S.done.error = ''; render(); }
    try {
      await call('printBill', id);
      if (S.done) S.done.print = 'ok';
    } catch (e) {
      if (S.done) { S.done.print = 'failed'; S.done.error = e.message; }
      else toast(e.message, 'error');
    }
    render();
  }

  // ---------- hidden figures (the eye button) ----------
  function hideReveal() {
    clearTimeout(S.reveal.timer);
    S.reveal = { on: false, today: null, timer: null, unlocked: S.reveal.unlocked };
    S.sales.day_data = null;
    S.sales.month_data = null;
    S.profit.data = null;
    render();
  }
  async function doReveal() {
    S.reveal.today = await call('dailyReport', todayKey());
    S.reveal.on = true;
    if (S.view === 'sales') await loadSales();
    if (S.view === 'profit') await loadProfit();
    if (S.view === 'ledger') await loadLedger();
    clearTimeout(S.reveal.timer);
    S.reveal.timer = setTimeout(hideReveal, REVEAL_MS);
    render();
  }
  async function toggleReveal() {
    if (S.reveal.on) return hideReveal();
    // The password (or PIN) is asked once. After that the eye just shows and hides until the program is closed, locked or logged out.
    if (S.settings.revealNeedsPassword && !S.reveal.unlocked) { S.modal = { type: 'password', error: '' }; render(); return; }
    await doReveal();
  }
  async function loadProfit() {
    S.profit.data = await call('profitReport', S.profit.day || S.profit.month || monthKey());
  }
  async function loadMail() {
    const st = await call('emailStatus');
    const e = (S.settings && S.settings.email) || {};
    S.settings = await call('getSettings');
    const c = S.settings.email || e;
    S.mail = { to: c.to || '', from: c.from || '', resetCode: !!c.resetCode, dailyPdf: !!c.dailyPdf, lowStock: !!c.lowStock, backupCopy: !!c.backupCopy, sendAt: c.sendAt || '23:00', appPw: '', ownerPw: '', error: '', status: st };
  }
  async function loadLedger() { S.ledger = await call('ledger'); }
  async function loadUdhaar() {
    const U = S.udhaar;
    U.list = await call('listUdhaar');
    if (U.sel) {
      try { U.detail = await call('udhaarCustomer', U.sel); } catch (e) { U.sel = null; U.detail = null; U.pay = null; }
    }
  }
  async function loadSales() {
    S.sales.day_data = await call('dailyReport', S.sales.day || todayKey());
    S.sales.month_data = await call('monthlyReport', S.sales.month || monthKey());
  }

  // ---------- screens: loading data when a page opens ----------
  async function go(view) {
    S.view = view;
    S.modal = null;
    S.done = null;
    S.toast = null;
    S.showPw = {};
    render();
    await safe(async () => {
      if (view === 'billing') S.suits = await call('listSuits', {});
      if (view === 'dashboard') S.dash = await call('dashboard');
      if (view === 'ledger' && S.reveal.on) await loadLedger();
      if (view === 'bills') await loadBills();
      if (view === 'returns') await loadReturns();
      if (view === 'inventory') {
        await reloadSuits();
        if (S.user.role === 'owner') S.stock.log = await call('listStockLog', 30);
      }
      if (view === 'sales' && S.reveal.on) await loadSales();
      if (view === 'profit' && S.reveal.on) await loadProfit();
      if (view === 'udhaar') await loadUdhaar();
      if (view === 'settings') {
        S.settings = await call('getSettings');
        S.recovery = await call('recoveryInfo');
        S.form = { ...S.settings, paymentMethodsText: S.settings.paymentMethods.join(', ') };
        S.users = await call('listUsers');
        S.printers = await call('listPrinters').catch(() => []);
        await loadMail();
        refreshInfo();
      }
      render();
    });
  }

  async function loadBills() {
    const f = S.bills;
    f.list = await call('searchBills', { text: f.text, from: f.from, to: f.to, status: f.state, limit: 150 });
    if (f.sel && !f.list.some((b) => b.id === f.sel)) { f.sel = null; f.preview = null; }
    render();
  }
  let billsTimer = null;
  function loadBillsSoon() {
    clearTimeout(billsTimer);
    billsTimer = setTimeout(() => safe(loadBills), 250);
  }

  // ---------- views ----------
  const EYE_OPEN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_SLASH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/><path d="M4 4l16 16"/></svg>';
  const eyeBtn = () => `<button class="eye" data-act="eye" aria-label="${S.reveal.on ? 'Hide sales' : 'Show sales'}" title="${S.reveal.on ? 'Hide sales' : 'Show sales'}">${S.reveal.on ? EYE_OPEN : EYE_SLASH}</button>`;
  const DOTS = '••••••';
  const shown = (n) => (S.reveal.on ? money(n) : DOTS);

  // A password box with an eye button, so what is being typed can be checked.
  function pwInput(id, bind, value, opts = {}) {
    const show = !!S.showPw[id];
    return `<div class="pw"><input id="${id}" type="${show ? 'text' : 'password'}" data-bind="${bind}" ${opts.digits ? 'data-kind="digits" maxlength="6" inputmode="numeric" autocomplete="off"' : ''} ${opts.enter ? `data-enter="${opts.enter}"` : ''} ${opts.autofocus ? 'data-autofocus="1"' : ''} aria-label="${esc(opts.label || 'Password')}" ${opts.placeholder ? `placeholder="${esc(opts.placeholder)}"` : ''} value="${esc(value)}" autocomplete="off">
      <button type="button" class="pweye" data-act="pwtoggle" data-for="${id}" aria-label="${show ? 'Hide' : 'Show'} password" title="${show ? 'Hide' : 'Show'} password">${show ? EYE_OPEN : EYE_SLASH}</button></div>`;
  }

  function viewLogin() {
    const L = S.login;
    const shop = esc(S.status.shopName);
    if (S.status.needsSetup) {
      return `<div class="login"><div class="box">
        <img class="loginlogo" src="logo.jpg" alt="${shop}"><div class="sub">First time set-up. Create the owner password.</div>
        <div class="stack">
          <div><label class="field" for="l-name">Your name</label><input id="l-name" type="text" data-bind="login.name" value="${esc(L.name)}"></div>
          <div><label class="field" for="l-pw">Password (at least 4 characters)</label>${pwInput('l-pw', 'login.password', L.password, { enter: 'setup', label: 'Password' })}</div>
          <div><label class="field" for="l-pw2">Type the password again</label>${pwInput('l-pw2', 'login.password2', L.password2, { enter: 'setup', label: 'Password again' })}</div>
          <button class="btn primary big" data-act="setup">Create and start</button>
          <div class="muted small">Next you will get a recovery code. Write it on paper. It is the only way back in if the password is forgotten.</div>
          <div class="err">${esc(L.error)}</div>
        </div></div></div>`;
    }
    if (L.mode === 'forgot' && L.method === 'pin') {
      return `<div class="login"><div class="box">
        <h1>Reset with my PIN</h1><div class="sub">Type your name and your 6-digit PIN, then choose a new password. Your bills and data stay as they are.</div>
        <div class="stack">
          <div><label class="field" for="l-user">Your name or username</label><input id="l-user" type="text" data-bind="login.username" data-enter="resetPinPw" value="${esc(L.username)}" autocomplete="off" data-autofocus="1"></div>
          <div><label class="field" for="l-pin">6-digit PIN</label>${pwInput('l-pin', 'login.code', L.code, { enter: 'resetPinPw', label: '6-digit PIN', digits: true })}</div>
          <div><label class="field" for="l-npw">New password (at least 4 characters)</label>${pwInput('l-npw', 'login.password', L.password, { enter: 'resetPinPw', label: 'New password' })}</div>
          <div><label class="field" for="l-npw2">Type the new password again</label>${pwInput('l-npw2', 'login.password2', L.password2, { enter: 'resetPinPw', label: 'New password again' })}</div>
          <button class="btn primary big" data-act="resetPinPw" ${L.busy ? 'disabled' : ''}>Set the new password</button>
          <div class="err">${esc(L.error)}</div>
          <button class="link" data-act="paperMethod" style="background:none;border:0;color:var(--accent);text-align:left;padding:0">Use the paper recovery code instead</button>
          <button class="link" data-act="backToLogin" style="background:none;border:0;color:var(--accent);text-align:left;padding:0">Back to log in</button>
        </div></div></div>`;
    }
    if (L.mode === 'forgot' && S.status.emailReady && L.method !== 'paper') {
      return `<div class="login"><div class="box">
        <h1>Forgot password</h1><div class="sub">${L.codeSent ? 'A 6-digit code was sent to ' + esc(S.status.emailTo) + '. It works once and expires in 10 minutes.' : 'We will email a 6-digit code to ' + esc(S.status.emailTo) + '.'}</div>
        <div class="stack">
          ${L.codeSent ? `<div><label class="field" for="l-ecode">6-digit code</label><input id="l-ecode" type="text" inputmode="numeric" maxlength="6" data-bind="login.code" data-kind="digits" data-enter="resetEmailPw" value="${esc(L.code)}" autocomplete="off" data-autofocus="1" style="letter-spacing:6px;font-size:20px;text-align:center"></div>
          <div><label class="field" for="l-npw">New password (at least 4 characters)</label>${pwInput('l-npw', 'login.password', L.password, { enter: 'resetEmailPw', label: 'New password' })}</div>
          <div><label class="field" for="l-npw2">Type the new password again</label>${pwInput('l-npw2', 'login.password2', L.password2, { enter: 'resetEmailPw', label: 'New password again' })}</div>
          <button class="btn primary big" data-act="resetEmailPw" ${L.busy ? 'disabled' : ''}>Set the new password</button>
          <button class="btn" data-act="sendEmailCode" ${L.busy ? 'disabled' : ''}>Send a new code</button>`
          : `<button class="btn primary big" data-act="sendEmailCode" ${L.busy ? 'disabled' : ''}>${L.busy ? 'Sending...' : 'Email me the code'}</button>`}
          <div class="err">${esc(L.error)}</div>
          <button class="link" data-act="paperMethod" style="background:none;border:0;color:var(--accent);text-align:left;padding:0">Use the paper recovery code instead</button>
          ${S.status.hasPin ? '<button class="link" data-act="pinMethod" style="background:none;border:0;color:var(--accent);text-align:left;padding:0">Use my 6-digit PIN instead</button>' : ''}
          <button class="link" data-act="backToLogin" style="background:none;border:0;color:var(--accent);text-align:left;padding:0">Back to log in</button>
        </div></div></div>`;
    }
    if (L.mode === 'forgot') {
      return `<div class="login"><div class="box">
        <h1>Forgot password</h1><div class="sub">${S.status.hasRecovery ? 'Type the recovery code you wrote down, then choose a new password. Your bills and data stay as they are.' : 'No recovery code was made on this computer yet. The owner can make one in Settings after logging in.'}</div>
        <div class="stack">
          <div><label class="field" for="l-code">Recovery code</label><input id="l-code" type="text" data-bind="login.code" data-enter="resetPw" value="${esc(L.code)}" placeholder="XXXX-XXXX-XXXX-XXXX" autocomplete="off" data-autofocus="1" style="letter-spacing:2px;text-transform:uppercase"></div>
          <div><label class="field" for="l-npw">New password (at least 4 characters)</label>${pwInput('l-npw', 'login.password', L.password, { enter: 'resetPw', label: 'New password' })}</div>
          <div><label class="field" for="l-npw2">Type the new password again</label>${pwInput('l-npw2', 'login.password2', L.password2, { enter: 'resetPw', label: 'New password again' })}</div>
          <button class="btn primary big" data-act="resetPw" ${S.status.hasRecovery && !L.busy ? '' : 'disabled'}>Set the new password</button>
          <div class="err">${esc(L.error)}</div>
          ${S.status.emailReady ? '<button class="link" data-act="emailMethod" style="background:none;border:0;color:var(--accent);text-align:left;padding:0">Email me a code instead</button>' : ''}
          ${S.status.hasPin ? '<button class="link" data-act="pinMethod" style="background:none;border:0;color:var(--accent);text-align:left;padding:0">Use my 6-digit PIN instead</button>' : ''}
          <button class="link" data-act="backToLogin" style="background:none;border:0;color:var(--accent);text-align:left;padding:0">Back to log in</button>
        </div></div></div>`;
    }
    if (L.mode === 'newcode') {
      return `<div class="login"><div class="box">
        <h1>Password changed</h1><div class="sub">Your old recovery code no longer works. Write this new one on paper and keep it somewhere safe, away from the shop computer.</div>
        <div class="stack"><div class="codebox" id="rc-code">${esc(L.newCode)}</div>
          <button class="btn primary big" data-act="codeDone">I have written it down. Go to log in</button></div></div></div>`;
    }
    return `<div class="login"><div class="box">
      <img class="loginlogo" src="logo.jpg" alt="${shop}"><div class="sub">Please log in</div>
      <div class="stack">
        <div><label class="field" for="l-user">Username or name</label><input id="l-user" type="text" data-bind="login.username" data-enter="login" value="${esc(L.username)}" placeholder="owner" autocomplete="off" data-autofocus="1"></div>
        <div><label class="field" for="l-pw">Password or 6-digit PIN</label>${pwInput('l-pw', 'login.password', L.password, { enter: 'login', label: 'Password or PIN' })}</div>
        <button class="btn primary big" data-act="login">Log in</button>
        <div class="err">${esc(L.error)}</div>
        <button class="link" data-act="forgotGo" style="background:none;border:0;color:var(--accent);text-align:left;padding:0;font-size:13px">Forgot password?</button>
      </div></div></div>`;
  }

  const TITLES = { dashboard: 'Dashboard', ledger: 'Ledger', billing: 'Checkout', inventory: 'Inventory', bills: 'Bills', returns: 'Returns', udhaar: 'Udhaar', profit: 'Analytics', sales: 'Sales', settings: 'Settings' };

  const SIZED = ['Kurtas', 'Waistcoats', 'Dress Coats'];
  const svgI = (d) => `<svg class="ico" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const POWER_ICO = svgI('<path d="M12 3v8"/><path d="M6.3 6.8a8 8 0 1 0 11.4 0"/>');
  const SWITCH_ICO = svgI('<path d="M4 8h14l-3-3"/><path d="M20 16H6l3 3"/>');
  const ICONS = {
    dashboard: '<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>',
    billing: '<path d="M3 4h2l2.4 11.2a1.5 1.5 0 0 0 1.5 1.2h8.2a1.5 1.5 0 0 0 1.5-1.1L20.5 8H6"/><circle cx="9.5" cy="20" r="1.3"/><circle cx="17" cy="20" r="1.3"/>',
    inventory: '<path d="M21 8 12 3 3 8l9 5 9-5Z"/><path d="M3 8v8l9 5 9-5V8"/><path d="M12 13v8"/>',
    bills: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2V3Z"/><path d="M9 8h6M9 12h6"/>',
    returns: '<path d="M9 7H5V3"/><path d="M5 7a8 8 0 1 1-1.4 5.5"/><path d="M10 12h5"/>',
    udhaar: '<circle cx="9" cy="8" r="3.2"/><path d="M3 20c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5"/><path d="M17 8v6M14.5 11h5"/>',
    profit: '<path d="M3 20h18"/><path d="M5 16l4-5 4 3 6-8"/><path d="M15 6h4v4"/>',
    ledger: '<path d="M5 3h12a2 2 0 0 1 2 2v16H7a2 2 0 0 1-2-2V3Z"/><path d="M9 8h6M9 12h6M9 16h4"/>',
    sales: '<circle cx="12" cy="12" r="9"/><path d="M12 7v10M9.5 9.5c0-1 1-1.7 2.5-1.7s2.5.7 2.5 1.8c0 2.4-5 1.2-5 3.9 0 1.1 1.1 1.8 2.5 1.8s2.5-.7 2.5-1.7"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1"/>',
  };
  const icon = (v) => `<svg class="ico" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[v] || ''}</svg>`;

  function shell(content) {
    const owner = S.user.role === 'owner';
    const items = [['dashboard', 'Dashboard'], ['billing', 'Checkout'], ['inventory', 'Inventory'], ['bills', 'Bills'], ['returns', 'Returns']];
    if (owner) items.push(['udhaar', 'Udhaar'], ['profit', 'Analytics'], ['ledger', 'Ledger'], ['sales', 'Sales'], ['settings', 'Settings']);
    const backupWarn = false;
    return `<div class="shell">
      <div class="navwrap"><nav class="nav">
        <div class="brand"><img class="brandmark" src="logo-mark.jpg" alt=""><img class="brandlogo" src="logo.jpg" alt="${esc(S.settings.shopName)}"></div>
        <div class="navitems">${items.map(([v, label]) => `<button class="item ${S.view === v ? 'on' : ''}" data-act="nav" data-view="${v}">${icon(v)}<span>${label}</span></button>`).join('')}</div>
        <div class="who"><div class="whoname"><b>${esc(S.user.name)}</b>${owner ? 'Owner' : 'Staff'}</div><div class="whobtns"><button class="swbtn" data-act="switchOpen">${SWITCH_ICO}<span>Switch</span></button><button class="outbtn" data-act="logout">${POWER_ICO}<span>Log out</span></button></div></div>
      </nav></div>
      <div class="main">
        <div class="top">
          <h1>${TITLES[S.view]}</h1><div class="grow"></div>
          ${S.upd && S.upd.status === 'ready' ? '<button class="upd-chip" data-act="installUpdate" title="Install the new version now">&#11014; Update ready: click to install</button>' : (S.upd && S.upd.status === 'downloading' ? '<span class="upd-chip busy">Downloading update ' + (S.upd.percent || 0) + '%</span>' : '')}
          ${owner ? `<div class="chip-eye">Today's sales <strong class="num">${S.reveal.on && S.reveal.today ? money(S.reveal.today.sales) : DOTS}</strong>${eyeBtn()}</div>` : ''}
        </div>
        <div class="content" ${S.view === 'billing' ? 'style="overflow:hidden"' : ''}>${content}</div>
      </div></div>`;
  }

  // ----- dashboard -----
  function viewDashboard() {
    const d = S.dash;
    if (!d) return '<div class="empty">Loading...</div>';
    const owner = S.user.role === 'owner';
    const hr = new Date().getHours();
    const hello = hr >= 5 && hr < 12 ? 'Good morning' : hr >= 12 && hr < 17 ? 'Good afternoon' : hr >= 17 && hr < 21 ? 'Good evening' : 'Good night';
    const dateTxt = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    const week = d.week || [];
    const dayName = (k) => new Date(k + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'short' });
    const peak = Math.max(1, ...week.map((w) => w.bills));
    const bars = week.map((w, n) => `<div class="bar ${n === week.length - 1 ? 'now' : ''}" title="${esc(dayName(w.dateKey))}: ${w.bills} bills"><b class="bn">${w.bills || ''}</b><i style="height:${Math.max(5, Math.round((w.bills / peak) * 100))}%"></i><span>${esc(dayName(w.dateKey))}</span></div>`).join('');
    const catTotal = (d.categories || []).reduce((n, c) => n + c.qty, 0) || 1;
    const CC = { Suits: '#c9a35b', Kurtas: '#6fd39a', Waistcoats: '#f0b35a', 'Dress Coats': '#7fb2ff', Shawls: '#b79cf0' };
    const catRows = (d.categories || []).map((c) => `<div class="crow"><span class="cn">${esc(c.name)}</span><div class="cbar"><i style="width:${Math.max(4, Math.round((c.qty / catTotal) * 100))}%;background:${CC[c.name] || '#7fb2ff'}"></i></div><b class="num">${Math.round((c.qty / catTotal) * 100)}%</b></div>`).join('') || '<div class="muted small">Sales this week will show up here.</div>';
    const topMax = Math.max(1, ...(d.top || []).map((t) => t.qty));
    const topRows = (d.top || []).map((t, n) => `<div class="mrow"><span class="rank">${n + 1}</span><span class="tn">${esc(t.name)}</span><div class="mbar gold"><i style="width:${Math.round((t.qty / topMax) * 100)}%"></i></div><b class="num">${t.qty}</b></div>`).join('') || '<div class="muted small">Nothing sold yet this week.</div>';
    const lowRows = d.low.map((x) => `<div class="lrow"><span><b>${esc(x.base || x.name)}</b>${x.size ? '<span class="subtag" style="margin-left:8px">' + esc(x.size) + '</span>' : ''}</span>${x.stock === 0 ? '<span class="pill bad">Out of stock</span>' : '<span class="pill warn">Only ' + x.stock + ' left</span>'}</div>`).join('') || '<div class="allgood">&#10003; Everything is in stock</div>';
    const kc = (cls, ic, k, val, sub) => `<div class="kc ${cls}"><div class="kic">${icon(ic)}</div><div class="kk">${k}</div><div class="kv num">${val}</div><div class="ks">${sub}</div></div>`;
    return `<div class="hero"><div><div class="hello">${hello}, ${esc(S.user.name)}</div><div class="muted">${esc(dateTxt)} &middot; ${esc(S.settings.shopName)}</div></div>
        <button class="btn primary big" data-act="nav" data-view="billing">+ New bill</button></div>
      <div class="kcards">
        ${kc('k-gold', 'billing', 'Bills today', d.bills, d.bills === 1 ? 'sale made so far' : 'sales made so far')}
        ${kc('k-teal', 'inventory', 'Pieces sold', d.items, 'handed over today')}
        ${kc(d.low.length ? 'k-amber' : 'k-green', 'ledger', 'Needs attention', d.low.length, d.low.length ? 'items low or out' : 'everything stocked')}
        ${owner ? kc('k-rose', 'udhaar', 'Udhaar customers', d.udhaarCustomers || 0, 'still to pay') : kc('k-navy', 'bills', 'This week', d.weekBills, 'bills in 7 days')}
      </div>
      <div class="dgrid">
        <div class="card"><h2>Last 7 days</h2><div class="muted small">Bills per day</div><div class="bars">${bars}</div></div>
        <div class="card"><h2>What is selling</h2><div class="muted small">Share of pieces sold this week</div><div class="clist">${catRows}</div></div>
      </div>
      <div class="dgrid3">
        <div class="card"><h2>Running low</h2><div class="muted small">Order these first</div><div class="llist">${lowRows}</div></div>
        <div class="card"><h2>Best sellers this week</h2><div class="muted small">Pieces sold</div><div class="mlist">${topRows}</div></div>
        <div class="card" style="padding:0;overflow:hidden"><div style="padding:18px 18px 6px"><h2>Recent bills</h2></div><table><tbody>
          ${d.recent.map((b) => `<tr><td><b>${esc(b.invoice || '')}</b> ${b.status === 'cancelled' ? '<span class="pill off">Cancelled</span>' : ''}<div class="muted small">${esc(when(b.at))}</div></td><td class="right"><span class="pill ok">${esc(b.method || '')}</span></td></tr>`).join('') || '<tr><td class="empty">No bills yet.</td></tr>'}</tbody></table></div>
      </div>
      <div class="muted small" style="margin-top:12px">Money figures are not shown here. Owners can see them in Sales and Analytics after clicking the eye.</div>`;
  }

  // ----- ledger (owner, hidden until the eye is clicked) -----
  function viewLedger() {
    const on = S.reveal.on;
    const L = on ? S.ledger : null;
    const v = (n) => (on && L ? money(n) : DOTS);
    const tile = (k, val, sub) => `<div class="stat"><div class="k">${k}</div><div class="v num">${val}</div>${sub ? '<div class="muted small" style="margin-top:4px">' + sub + '</div>' : ''}</div>`;
    return `<div class="card row between" style="margin-bottom:12px"><div class="muted">${on ? 'Figures are visible for a few seconds, then hide again.' : 'The ledger is hidden. Click the eye to show it.'}</div>${eyeBtn()}</div>
      <div class="stats">
        ${tile('Stock worth (at cost)', v(L ? L.stock.atCost : 0), L && L.stock.uncosted ? L.stock.uncosted + ' items have no cost set' : '')}
        ${tile('Stock worth (at selling price)', v(L ? L.stock.atPrice : 0), L ? L.stock.pieces + ' pieces counted' : '')}
        ${tile("Today's sales", v(L ? L.today : 0))}
        ${tile("Yesterday's sales", v(L ? L.yesterday : 0))}
        ${tile('Total since opening', v(L ? L.lifetime : 0), L ? L.bills + ' bills' : '')}
        ${tile('Best seller today', on && L ? (L.topToday ? esc(L.topToday.name) + ' x' + L.topToday.qty : '-') : DOTS)}
      </div>
      ${L && L.stock.byCategory.length ? `<div class="card" style="padding:0;overflow:hidden;margin-top:12px"><table><thead><tr><th>Stock by category</th><th class="right">Pieces</th><th class="right">Worth</th></tr></thead><tbody>
        ${L.stock.byCategory.map((c) => `<tr><td>${esc(c.name)}</td><td class="right num">${c.pieces}</td><td class="right num">${money(c.atPrice)}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
  }

  // ----- billing -----
  function viewBilling() {
    const groups = [...new Set(S.suits.map((s) => s.group).filter(Boolean))].sort();
    const q = S.search.trim().toLowerCase();
    const list = S.suits.filter((s) => (S.group === 'All' || s.group === S.group) && (!q || s.name.toLowerCase().includes(q)));
    const inBill = new Map(S.bill.lines.map((l) => [l.suitId, l.qty]));
    let tiles;
    if (!S.suits.length) {
      tiles = `<div class="empty" style="grid-column:1/-1">There are no suits in the price list yet.${S.user.role === 'owner' ? '<br><br><button class="btn primary" data-act="nav" data-view="inventory">Add suits</button>' : '<br>Ask the owner to add them.'}</div>`;
    } else if (!list.length) {
      tiles = '<div class="empty" style="grid-column:1/-1">No suit matches this search.</div>';
    } else {
      const seen = new Set();
      tiles = list.map((s) => {
        if (s.base && s.size && SIZED.includes(s.group)) {
          if (seen.has(s.base)) return '';
          seen.add(s.base);
          const sibs = list.filter((x) => x.base === s.base);
          const counted = sibs.filter((x) => stockOf(x) !== null);
          const total = counted.reduce((n, x) => n + x.stock, 0);
          const allOut = counted.length === sibs.length && total === 0;
          const prices = sibs.map((x) => x.price);
          const lo = Math.min(...prices); const hi = Math.max(...prices);
          const q = sibs.reduce((n, x) => n + (inBill.get(x.id) || 0), 0);
          const order = ['S', 'M', 'L', 'XL', 'XXL'];
          const sorted = sibs.slice().sort((x, y) => order.indexOf(x.size) - order.indexOf(y.size));
          let cur = sorted.find((x) => x.id === S.sizeSel[s.base]) || sorted.find((x) => stockOf(x) !== 0) || sorted[0];
          const cst = stockOf(cur);
          const lowAt = S.settings.lowStockAt;
          const lab = (x) => { const xs = stockOf(x); return xs === null ? '' : xs === 0 ? '<i class="ddst out">Out of Stock</i>' : xs <= lowAt ? `<i class="ddst low">Only ${xs} left</i>` : `<i class="ddst">${xs} in stock</i>`; };
          const open = S.dd === s.base;
          const ddl = open ? `<div class="ddlist">${sorted.map((x) => `<button class="ddopt ${x.id === cur.id ? 'on' : ''}" data-act="ddPick" data-base="${esc(s.base)}" data-id="${x.id}"><span class="szb">${esc(x.size)}</span><span class="grow">Size ${esc(x.size)}</span>${lab(x)}</button>`).join('')}</div>` : '';
          return `<div class="tile cardtile ${q ? 'in' : ''}">
            <span class="nm">${esc(s.base)}</span><span class="cat">${esc(s.group || '')}</span>
            <div class="dd"><button class="ddbtn" data-act="ddToggle" data-base="${esc(s.base)}" aria-label="Select size"><span class="szb">${esc(cur.size)}</span><span class="grow">Size ${esc(cur.size)}</span>${lab(cur)}<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg></button>${ddl}</div>
            <span class="pr num">${money(cur.price)}</span>
            <button class="btn primary addbtn" data-act="tile" data-id="${cur.id}" ${cst === 0 ? 'disabled' : ''}>${cst === 0 ? 'Out of stock' : '+ Add to Order'}</button>${q ? `<span class="qty">x${q}</span>` : ''}</div>`;
        }
        const st = stockOf(s);
        const low = st !== null && st > 0 && st <= S.settings.lowStockAt;
        const stk = st === null ? '' : st === 0 ? '<span class="stk out">Out of stock</span>' : `<span class="stk ${low ? 'low' : ''}">${low ? 'Only ' + st + ' left' : st + ' in stock'}</span>`;
        return `<div class="tile cardtile ${inBill.has(s.id) ? 'in' : ''} ${st === 0 ? 'out' : ''}">
          <span class="nm">${esc(s.name)}</span><span class="cat">${esc(s.group || '')}</span>
          <div class="stkline">${stk || '<span class="stk">Not counted</span>'}</div>
          <span class="pr num">${money(s.price)}</span>
          <button class="btn primary addbtn" data-act="tile" data-id="${s.id}" ${st === 0 ? 'disabled' : ''}>${st === 0 ? 'Out of stock' : '+ Add to Order'}</button>${inBill.has(s.id) ? `<span class="qty">x${inBill.get(s.id)}</span>` : ''}</div>`;
      }).join('');
    }
    return `<div class="billing">
      <div class="picker">
        <div class="row">
          <input id="search" type="text" placeholder="Type a suit name, then tap it (Enter adds it if only one matches)" data-bind="search" data-rerender="1" data-enter="searchEnter" value="${esc(S.search)}" data-autofocus="1" autocomplete="off">
        </div>
        ${groups.length ? `<div class="chips">${['All', ...groups].map((g) => `<button class="chip ${S.group === g ? 'on' : ''}" data-act="group" data-v="${esc(g)}">${esc(g)}</button>`).join('')}</div>` : ''}
        <div class="tiles" data-keep-scroll="tiles">${tiles}</div>
      </div>
      ${billPanel()}
    </div>`;
  }

  function billPanel() {
    const b = S.bill;
    const c = billCalc();
    const lines = b.lines.length
      ? b.lines.map((l) => `<div class="line">
          <div class="nm">${esc(l.name)}</div><div class="amt num">${money(l.price * l.qty)}</div>
          <div class="qtybox"><button data-act="qminus" data-id="${l.suitId}" aria-label="One less">-</button>
            <input id="q-${l.suitId}" type="number" min="1" max="${M.MAX_QTY}" step="1" value="${l.qty}" data-qty="${l.suitId}" aria-label="Quantity of ${esc(l.name)}">
            <button data-act="qplus" data-id="${l.suitId}" aria-label="One more">+</button>
            <span class="muted small num">&nbsp;${money(l.price)} each</span></div>
          <div class="right"><button class="x" data-act="rm" data-id="${l.suitId}">Remove</button></div></div>`).join('')
      : '<div class="empty">The bill is empty.<br>Tap a suit on the left.</div>';
    const pctChips = [5, 10, 15].map((n) => `<button class="chip ${b.discType === 'pct' && b.discVal === String(n) ? 'on' : ''}" data-act="dchip" data-v="${n}">${n}%</button>`).join('');
    const methods = S.settings.paymentMethods.map((m) => `<button class="chip ${b.method === m ? 'on' : ''}" data-act="method" data-v="${esc(m)}">${esc(m)}</button>`).join('');
    const t = c.t;
    return `<div class="billpanel">
      <div class="head row between"><h2>Current bill</h2><button class="btn small" data-act="clearBill" ${b.lines.length ? '' : 'disabled'}>Clear</button></div>
      <div class="lines" data-keep-scroll="lines">${lines}</div>
      <div class="foot">
        <div class="stack" style="gap:8px">
          <div class="row wrap"><span class="muted small" style="width:58px">Discount</span>
            <div class="chips"><button class="chip ${b.discVal === '' ? 'on' : ''}" data-act="dchip" data-v="">None</button>${pctChips}</div></div>
          <div class="row"><div class="seg"><button data-act="dtype" data-v="pct" class="${b.discType === 'pct' ? 'on' : ''}">%</button><button data-act="dtype" data-v="amt" class="${b.discType === 'amt' ? 'on' : ''}">Rs.</button></div>
            <input id="discval" type="text" inputmode="decimal" placeholder="Other discount" data-bind="bill.discVal" data-kind="decimal" data-rerender="1" value="${esc(b.discVal)}" style="max-width:130px" aria-label="Discount amount">
            <span class="muted small num">${t && t.discount ? 'minus ' + money(t.discount) : ''}</span></div>
          <div>
            <div class="sum"><span class="muted">Subtotal</span><span class="num">${t ? money(t.subtotal) : '-'}</span></div>
            ${t && t.discount ? `<div class="sum"><span class="muted">Discount ${t.discountType === 'pct' ? '(' + Number(t.discountValue) + '%)' : ''}</span><span class="num">-${money(t.discount)}</span></div>` : ''}
            <div class="sum total"><span>Total</span><span class="num">${t ? money(t.total) : 'Rs. 0'}</span></div>
          </div>
          <div class="seg"><button data-act="credit" data-v="" class="${b.credit ? '' : 'on'}">Paid in full</button><button data-act="credit" data-v="1" class="${b.credit ? 'on' : ''}">Udhaar</button></div>
          <div class="chips">${methods}</div>
          ${b.credit
            ? `<div class="row"><input id="received" type="text" inputmode="numeric" placeholder="Paid now (leave empty if nothing)" data-bind="bill.received" data-kind="digits" data-rerender="1" data-enter="saveEnter" value="${esc(b.received)}" aria-label="Paid now"></div>
              ${c.due !== undefined ? `<div class="change due"><span>Left to pay (udhaar)</span><span class="num">${money(c.due)}</span></div>` : ''}`
            : isCash(b.method) ? `<div class="row"><input id="received" type="text" inputmode="numeric" placeholder="Amount received" data-bind="bill.received" data-kind="digits" data-rerender="1" data-enter="saveEnter" value="${esc(b.received)}" aria-label="Amount received">
              <button class="btn" data-act="exact" ${t ? '' : 'disabled'}>Exact</button></div>
            ${c.rec !== null && c.ok ? `<div class="change"><span>Change to return</span><span class="num">${money(c.change)}</span></div>` : ''}`
            : `<div class="muted small">${esc(b.method)}: the amount received equals the total.</div>`}
          <div class="row"><input type="text" id="cname" placeholder="${b.credit ? 'Customer name (needed)' : 'Customer (optional)'}" data-bind="bill.name" value="${esc(b.name)}" aria-label="Customer name">
            <input type="text" id="cphone" placeholder="${b.credit ? 'Phone (needed)' : 'Phone (optional)'}" data-bind="bill.phone" value="${esc(b.phone)}" aria-label="Customer phone"></div>
        </div>
      </div>
      <div class="actions">
        <button class="btn primary big" data-act="save" data-print="1" ${c.ok && !S.saving ? '' : 'disabled'}>${S.saving ? 'Saving...' : 'Save and print'}</button>
        <button class="btn" data-act="save" data-print="" ${c.ok && !S.saving ? '' : 'disabled'}>Save without printing</button>
        <div class="hint">${c.ok ? '' : esc(c.hint)}</div>
      </div></div>`;
  }

  // ----- bills -----
  function updLine() {
    const u = S.upd || { status: 'idle' };
    const t = { idle: 'Not checked yet in this session.', checking: 'Checking for a new version...', downloading: 'Downloading version ' + esc(u.version || '') + ' (' + (u.percent || 0) + '%)...', ready: 'Version ' + esc(u.version || '') + ' is ready to install. Your data is not touched.', none: 'You have the newest version.', error: 'Could not check right now (is the internet on?).', dev: 'Updates work in the installed program only.' }[u.status] || '';
    return '<div class="' + (u.status === 'ready' ? 'pill ok' : 'muted') + '" style="align-self:flex-start">' + t + '</div>';
  }
  async function pollUpdate() { try { S.upd = await call('updateStatus'); } catch (e) { /* ignore */ } }

  function viewBills() {
    const f = S.bills;
    const rows = (f.list || []).map((b) => `<tr class="click ${f.sel === b.id ? 'sel' : ''}" data-act="pickBill" data-id="${b.id}">
      <td class="num"><b class="inv">${esc(b.invoice || pad4(b.no))}</b></td><td class="num">${when(b.createdAt)}</td>
      <td>${esc(b.customerName || '')} <span class="muted small">${esc(b.customerPhone || '')}</span></td>
      <td class="right num"><b>${money(b.total)}</b></td><td><span class="mpill">${esc(b.method)}</span></td>
      <td>${b.returnState === 'full' ? '<span class="pill ret">Returned</span> ' : b.returnState === 'partial' ? '<span class="pill ret">Part returned</span> ' : ''}${b.exchangeOf ? '<span class="pill exc">Exchange</span> ' : ''}${b.status === 'cancelled' ? '<span class="pill bad">Cancelled</span>' : ''}${b.status !== 'cancelled' && b.due > 0 ? '<span class="pill off">Udhaar</span>' : ''}</td></tr>`).join('');
    const sel = f.sel && (f.list || []).find((b) => b.id === f.sel);
    return `<div class="split">
      <div>
        <div class="card row wrap" style="margin-bottom:12px">
          <div class="field-wrap" style="min-width:220px"><label class="field" for="bq">Find by invoice number, customer, phone or suit</label><input id="bq" type="text" data-bind="bills.text" data-bills="1" value="${esc(f.text)}" placeholder="For example BS-0012, 12, Imran, 0300..., Navy"></div>
          <div><label class="field" for="bfrom">From</label><input id="bfrom" type="date" data-bind="bills.from" data-bills="1" value="${esc(f.from)}"></div>
          <div><label class="field" for="bto">To</label><input id="bto" type="date" data-bind="bills.to" data-bills="1" value="${esc(f.to)}"></div>
          <div><label class="field" for="bst">Status</label><select id="bst" data-bind="bills.state" data-bills="1"><option value="">All</option><option value="paid" ${f.state === 'paid' ? 'selected' : ''}>Paid</option><option value="cancelled" ${f.state === 'cancelled' ? 'selected' : ''}>Cancelled</option></select></div>
        </div>
        <div class="card" style="padding:0;overflow:hidden">
          <table><thead><tr><th>Invoice</th><th>Date and time</th><th>Customer</th><th class="right">Total</th><th>Paid by</th><th></th></tr></thead>
          <tbody>${rows || '<tr><td colspan="6" class="empty">No bills found.</td></tr>'}</tbody></table>
        </div>
      </div>
      <div>${sel ? billDetail(sel) : '<div class="card empty">Pick a bill to see it, reprint it, or cancel it.</div>'}</div>
    </div>`;
  }

  function billDetail(b) {
    const owner = S.user.role === 'owner';
    return `<div class="card billcard">
      <div class="row between"><h2>Bill ${esc(b.invoice || pad4(b.no))}</h2>${b.status === 'cancelled' ? '<span class="pill bad">Cancelled</span>' : '<span class="pill ok">Paid</span>'}</div>
      <div class="muted small" style="margin:4px 0 10px">${when(b.createdAt)} &middot; ${esc(b.cashier)}${b.customerName ? ' &middot; ' + esc(b.customerName) : ''}${b.customerPhone ? ' ' + esc(b.customerPhone) : ''}</div>
      <table>${b.lines.map((l) => `<tr><td>${esc(l.name)}<div class="muted small">${l.qty} x ${money(l.price)}${l.returned ? ' &middot; ' + l.returned + ' returned' : ''}</div></td><td class="right num">${money(l.amount)}</td></tr>`).join('')}</table>
      <div style="margin-top:8px">
        <div class="sum"><span class="muted">Subtotal</span><span class="num">${money(b.subtotal)}</span></div>
        ${b.discount ? `<div class="sum"><span class="muted">Discount ${b.discountType === 'pct' ? '(' + Number(b.discountValue) + '%)' : ''}</span><span class="num">-${money(b.discount)}</span></div>` : ''}
        <div class="sum" style="font-size:18px;font-weight:700"><span>Total</span><span class="num">${money(b.total)}</span></div>
        ${b.due > 0
          ? `<div class="sum muted"><span>Udhaar</span><span class="num">Paid ${money(b.paid)}, owes ${money(b.due)}</span></div>`
          : `<div class="sum muted"><span>Paid by ${esc(b.method)}</span><span class="num">${isCash(b.method) ? 'Received ' + money(b.received) + ', change ' + money(b.change) : ''}</span></div>`}
        ${owner && b.status === 'paid' && 'profit' in b ? `<div class="sum muted"><span>Profit on this bill</span><span class="num">${b.profit === null ? 'cost not set' : shown(b.profit)}</span></div>` : ''}
        ${b.exchangeCredit > 0 ? `<div class="sum muted"><span>Credit from ${esc(b.exchangeOfInvoice || 'old bill')}</span><span class="num">-${money(b.exchangeCredit)}</span></div>` : ''}
        ${b.status === 'cancelled' ? `<div class="hint" style="margin-top:8px">Cancelled by ${esc(b.cancelledBy)}: ${esc(b.cancelReason)}</div>` : ''}
      </div>
      ${b.returns ? `<div class="rsum"><div class="muted small" style="letter-spacing:1px;text-transform:uppercase;font-weight:700">Return history</div>${b.returns.map((r) => `<div class="sum"><span><span class="pill ${r.type === 'exchange' ? 'exc' : 'ret'}">${r.type === 'exchange' ? 'Exchange' : 'Return'}</span> <b>${esc(r.ref)}</b> <span class="muted small">${when(r.createdAt)}${r.newInvoice ? ' &rarr; ' + esc(r.newInvoice) : ''}</span></span><span class="num">${money(r.value)}</span></div>`).join('')}</div>` : ''}
      <div class="row wrap" style="margin-top:12px">
        ${b.status === 'paid' && b.returnState !== 'full' ? `<button class="btn" data-act="returnStart" data-id="${b.id}">Return / Exchange</button>` : ''}
        ${b.status === 'paid' ? `<button class="btn primary" data-act="reprint" data-id="${b.id}">Reprint (marked duplicate)</button>` : ''}
        <button class="btn" data-act="previewBill" data-id="${b.id}">${S.bills.preview ? 'Hide receipt' : 'Show receipt'}</button>
        <button class="btn" data-act="pdfBill" data-id="${b.id}">Save as PDF</button>
        ${owner && b.status === 'paid' ? `<button class="btn danger" data-act="cancelAsk" data-id="${b.id}">Cancel this bill</button>` : ''}
      </div>
      ${S.bills.preview ? `<div style="margin-top:12px"><iframe class="receipt-frame" sandbox="" srcdoc="${esc(S.bills.preview)}" title="Receipt"></iframe></div>` : ''}
    </div>`;
  }

  // ----- returns and exchanges -----
  async function loadReturns() {
    const r = S.ret;
    const res = await call('listReturns', { text: r.text, limit: 200 });
    r.list = res.records; r.summary = res.summary;
    if (r.sel && !r.list.some((x) => x.id === r.sel)) r.sel = null;
    render();
  }
  let retTimer = null;
  function loadReturnsSoon() { clearTimeout(retTimer); retTimer = setTimeout(() => safe(loadReturns), 250); }

  function viewReturns() {
    const r = S.ret;
    const owner = S.user.role === 'owner';
    const sm = r.summary || { today: 0, month: 0, exchanges: 0 };
    const kc = (cls, ic, k, val, sub) => `<div class="kc ${cls}"><div class="kic">${icon(ic)}</div><div class="kk">${k}</div><div class="kv num">${val}</div><div class="ks">${sub}</div></div>`;
    const rows = (r.list || []).map((x) => `<tr class="click ${r.sel === x.id ? 'sel' : ''}" data-act="pickReturn" data-id="${x.id}">
      <td class="num"><b class="inv">${esc(x.ref)}</b></td><td class="num">${when(x.createdAt)}</td><td class="num">${esc(x.invoice)}</td>
      <td>${esc(x.customerName || '')}</td><td><span class="pill ${x.type === 'exchange' ? 'exc' : 'ret'}">${x.type === 'exchange' ? 'Exchange' : 'Return'}</span></td>
      <td class="right num"><b>${money(x.value)}</b></td></tr>`).join('');
    const sel = r.sel && (r.list || []).find((x) => x.id === r.sel);
    const found = (r.found || []).map((b) => `<div class="rline" style="grid-template-columns:1fr auto auto"><span><b class="inv">${esc(b.invoice)}</b> <span class="muted small">${when(b.createdAt)} ${esc(b.customerName || '')}</span></span><span class="num">${money(b.total)}</span>${b.returnState === 'full' ? '<span class="pill ret">All returned</span>' : `<button class="btn primary" data-act="returnStart" data-id="${b.id}">Start</button>`}</div>`).join('');
    return `<div class="kcards">
        ${kc('k-coral', 'returns', 'Returns today', sm.today, 'handled today')}
        ${kc('k-navy', 'bills', 'This month', sm.month, 'returns and exchanges')}
        ${kc('k-teal', 'billing', 'Exchanges', sm.exchanges, 'all time')}
        ${owner ? kc('k-rose', 'sales', 'Paid back this month', `<span>${shown(sm.monthCashOut || 0)}</span>`, 'money given to customers') : ''}
      </div>
      <div class="card" style="margin-bottom:12px">
        <h2>Start a return or exchange</h2>
        <div class="row wrap"><div class="field-wrap" style="min-width:240px"><label class="field" for="rf">Bill number (for example BS-0110 or 110), customer or phone</label><input id="rf" type="text" data-bind="ret.find" data-enter="retFind" value="${esc(r.find)}" placeholder="BS-0110"></div>
          <button class="btn primary" data-act="retFind">Find bill</button></div>
        ${r.found ? (found || '<div class="muted" style="margin-top:8px">No paid bill found.</div>') : ''}
      </div>
      <div class="split"><div>
        <div class="card row wrap" style="margin-bottom:12px"><div class="field-wrap"><label class="field" for="rq">Search the records</label><input id="rq" type="text" data-bind="ret.text" data-retq="1" value="${esc(r.text)}" placeholder="RET-0001, BS-0110, customer, reason, suit"></div></div>
        <div class="card" style="padding:0;overflow:hidden"><table><thead><tr><th>Record</th><th>Date and time</th><th>Bill</th><th>Customer</th><th>Type</th><th class="right">Value</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="6" class="empty">No returns or exchanges yet.</td></tr>'}</tbody></table></div>
      </div><div>${sel ? retDetail(sel) : '<div class="card empty">Pick a record to see it, or find a bill above to start a new one.</div>'}</div></div>`;
  }

  function retDetail(x) {
    return `<div class="card billcard">
      <div class="row between"><h2>${esc(x.ref)}</h2><span class="pill ${x.type === 'exchange' ? 'exc' : 'ret'}">${x.type === 'exchange' ? 'Exchange' : 'Return'}</span></div>
      <div class="muted small" style="margin:4px 0 10px">${when(x.createdAt)} &middot; done by ${esc(x.cashier)} &middot; approved by ${esc(x.approvedBy)}<br>Bill ${esc(x.invoice)}${x.newInvoice ? ' &rarr; new bill ' + esc(x.newInvoice) : ''}${x.customerName ? ' &middot; ' + esc(x.customerName) : ''}</div>
      <table>${x.lines.map((l) => `<tr><td>${esc(l.name)}<div class="muted small">${l.qty} piece${l.qty === 1 ? '' : 's'} &middot; ${l.restock ? 'back in stock' : 'not put back in stock'}</div></td><td class="right num">${money(l.amount)}</td></tr>`).join('')}</table>
      <div style="margin-top:8px">
        <div class="sum" style="font-size:18px;font-weight:700"><span>Return value</span><span class="num">${money(x.value)}</span></div>
        ${x.credit > 0 ? `<div class="sum muted"><span>Used for new goods</span><span class="num">${money(x.credit)}</span></div>` : ''}
        ${x.toUdhaar > 0 ? `<div class="sum muted"><span>Taken off udhaar</span><span class="num">${money(x.toUdhaar)}</span></div>` : ''}
        ${x.cashOut > 0 ? `<div class="sum muted"><span>Given back by ${esc(x.method)}</span><span class="num">${money(x.cashOut)}</span></div>` : ''}
        <div class="hint" style="margin-top:8px">Reason: ${esc(x.reason)}</div>
      </div>
      <div class="row wrap" style="margin-top:12px"><button class="btn primary" data-act="printReturnSlip" data-id="${x.id}">Print slip</button>
        <button class="btn" data-act="openBillFromRet" data-id="${x.billId}">Open the bill</button></div></div>`;
  }

  const RET_REASONS = ['Size problem', 'Colour or design', 'Damaged', 'Changed mind', 'Other'];
  function retCalc(m) {
    let value = 0;
    m.info.lines.forEach((l) => { value += l.refund[Math.min(m.qtys[l.idx] || 0, l.left)] || 0; });
    const toU = Math.min(value, m.info.udhaarRoom);
    const avail = value - toU;
    let newTotal = 0;
    m.newLines.forEach((n) => { const x = S.suits.find((z) => z.id === n.suitId); if (x) newTotal += x.price * n.qty; });
    const exch = m.mode === 'exchange';
    return { value, toU, avail, newTotal, exch, pay: exch ? Math.max(0, newTotal - avail) : 0, back: exch ? Math.max(0, avail - newTotal) : avail };
  }

  function retWizard(m) {
    const c = retCalc(m);
    const methods = S.settings.paymentMethods;
    const chips = (cur, act) => `<div class="chips">${methods.map((x) => `<button class="chip ${cur === x ? 'on' : ''}" data-act="${act}" data-v="${esc(x)}">${esc(x)}</button>`).join('')}</div>`;
    const lines = m.info.lines.map((l) => `<div class="rline ${l.left === 0 ? 'off' : ''}"><div><b>${esc(l.name)}</b><div class="muted small">Bought ${l.qty} x ${money(l.price)}${l.returned ? ' &middot; ' + l.returned + ' already returned' : ''}</div></div>
      <div class="num muted small">${(m.qtys[l.idx] || 0) > 0 ? money(l.refund[m.qtys[l.idx]]) : ''}</div>
      ${l.left === 0 ? '<span class="pill ret">Returned</span>' : `<div class="stepper"><button data-act="retQty" data-idx="${l.idx}" data-d="-1" aria-label="Less">&minus;</button><span>${m.qtys[l.idx] || 0}</span><button data-act="retQty" data-idx="${l.idx}" data-d="1" aria-label="More">+</button></div>`}</div>`).join('');
    const q = m.newQ.trim().toLowerCase();
    const picks = c.exch && q ? S.suits.filter((x) => x.active !== false && (stockOf(x) === null || stockOf(x) > 0) && x.name.toLowerCase().includes(q)).slice(0, 12) : [];
    const newRows = m.newLines.map((n) => { const x = S.suits.find((z) => z.id === n.suitId); return x ? `<div class="rline"><div><b>${esc(x.name)}</b><div class="muted small">${money(x.price)} each</div></div><div class="num muted small">${money(x.price * n.qty)}</div><div class="stepper"><button data-act="retNewQty" data-id="${x.id}" data-d="-1">&minus;</button><span>${n.qty}</span><button data-act="retNewQty" data-id="${x.id}" data-d="1">+</button></div></div>` : ''; }).join('');
    return `<div class="overlay"><div class="dialog xl" role="dialog" aria-label="Return or exchange"><div class="row between"><h2>Return / Exchange &middot; Bill ${esc(m.info.bill.invoice)}</h2><span class="pill ${c.exch ? 'exc' : 'ret'}">${c.exch ? 'Exchange' : 'Return'}</span></div>
      <div class="rw"><div>
        <h3>1. What is coming back</h3>${lines}
        <h3 style="margin-top:14px">2. Why</h3><div class="chips">${RET_REASONS.map((x) => `<button class="chip ${m.reason === x ? 'on' : ''}" data-act="retReason" data-v="${x}">${x}</button>`).join('')}</div>
        ${m.reason === 'Other' ? `<input id="r-why" type="text" data-bind="modal.reasonText" value="${esc(m.reasonText)}" placeholder="Write the reason" style="margin-top:8px">` : ''}
        <label style="display:flex;gap:8px;align-items:center;margin-top:14px"><input type="checkbox" data-bind="modal.restock" ${m.restock ? 'checked' : ''}> Put the cloth back in stock</label>
        <div class="muted small" style="margin-top:2px">Untick it if the cloth is too damaged to sell again.</div>
      </div><div>
        <h3>3. What does the customer want?</h3>
        <div class="seg"><button class="${c.exch ? '' : 'on'}" data-act="retMode" data-v="return">Money back</button><button class="${c.exch ? 'on' : ''}" data-act="retMode" data-v="exchange">Exchange for other cloth</button></div>
        ${c.exch ? `<input id="r-find" type="text" data-bind="modal.newQ" data-rerender="1" value="${esc(m.newQ)}" placeholder="Type the new suit name" style="margin-top:10px">
          ${picks.length ? `<div class="rpick">${picks.map((x) => `<button data-act="retNewAdd" data-id="${x.id}"><span>${esc(x.name)}</span><span class="num">${money(x.price)}</span></button>`).join('')}</div>` : ''}${newRows}` : ''}
        <div class="rsum">
          <div class="sum"><span class="muted">Return value</span><span class="num"><b>${money(c.value)}</b></span></div>
          ${c.toU > 0 ? `<div class="sum"><span class="muted">Taken off udhaar</span><span class="num">-${money(c.toU)}</span></div>` : ''}
          ${c.exch ? `<div class="sum"><span class="muted">New goods</span><span class="num">${money(c.newTotal)}</span></div>` : ''}
          ${c.pay > 0 ? `<div class="muted small" style="margin-top:6px">Customer pays</div><div class="big pay num">${money(c.pay)}</div>` : `<div class="muted small" style="margin-top:6px">${c.back > 0 ? 'Give back to the customer' : 'Nothing to pay either way'}</div><div class="big num">${money(c.back)}</div>`}
        </div>
        ${c.pay > 0 ? `<div style="margin-top:10px"><label class="field">Customer pays by</label>${chips(m.payMethod, 'retPayM')}${isCash(m.payMethod) ? `<input id="r-recv" type="text" inputmode="numeric" data-kind="digits" data-bind="modal.received" value="${esc(m.received)}" placeholder="Amount received" style="margin-top:8px">` : ''}</div>` : ''}
        ${c.back > 0 ? `<div style="margin-top:10px"><label class="field">Money given back by</label>${chips(m.refundMethod, 'retRefM')}</div>` : ''}
        <div style="margin-top:12px"><label class="field" for="r-secret">Owner password or PIN (the owner approves every return)</label>${pwInput('r-secret', 'modal.secret', m.secret || '', { enter: 'retSubmit' })}</div>
      </div></div>
      <div class="err">${esc(m.error)}</div>
      <div class="row" style="margin-top:8px"><button class="btn" data-act="modalCancel">Cancel</button><button class="btn primary grow" data-act="retSubmit" ${m.busy ? 'disabled' : ''}>${c.exch ? 'Complete exchange' : 'Complete return'}</button></div></div></div>`;
  }

  function retDoneHtml(m) {
    const r = m.res.record;
    return `<div class="overlay"><div class="dialog" role="dialog" aria-label="Done"><h2>${esc(r.ref)} saved</h2><div class="stack">
      <div class="sum total"><span>Return value</span><span class="num">${money(r.value)}</span></div>
      ${r.cashOut > 0 ? `<div class="big-change num">Give back: ${money(r.cashOut)}</div><div class="muted small right">by ${esc(r.method)}</div>` : ''}
      ${m.res.newBill ? `<div class="muted">New bill ${esc(m.res.newBill.invoice)}${m.res.newBill.paid > 0 ? ' &middot; customer pays ' + money(m.res.newBill.paid) : ' &middot; nothing more to pay'}</div>` : ''}
      <div class="row wrap"><button class="btn" data-act="printReturnSlip" data-id="${r.id}">Print slip</button>${m.res.newBill ? `<button class="btn" data-act="printNewBill" data-id="${m.res.newBill.id}">Print new bill</button>` : ''}</div>
      <button class="btn primary" data-act="retDone" data-autofocus="1">Done</button></div></div></div>`;
  }

  // ----- inventory: the suits, their prices, costs and how many are in the shop -----
  function viewInventory() {
    const owner = S.user.role === 'owner';
    const all = owner ? S.prices.all : S.suits;
    const q = S.prices.q.trim().toLowerCase();
    const list = all.filter((s) => !q || s.name.toLowerCase().includes(q) || (s.group || '').toLowerCase().includes(q));
    const lowAt = S.settings.lowStockAt;
    const counted = all.filter((s) => s.active && stockOf(s) !== null);
    const pieces = counted.reduce((n, s) => n + s.stock, 0);
    const outN = counted.filter((s) => s.stock === 0).length;
    const lowN = counted.filter((s) => s.stock > 0 && s.stock <= lowAt).length;
    const noCost = '<span class="muted small">not set</span>';
    const stockCell = (s) => {
      const st = stockOf(s);
      if (st === null) return '<span class="muted small">not counted</span>';
      if (st === 0) return '<span class="pill bad">Out</span>';
      return `<b class="num">${st}</b>${st <= lowAt ? ' <span class="pill warn">Low</span>' : ''}`;
    };
    const rowOf = (s, child) => {
      const has = s.cost !== null && s.cost !== undefined;
      return `<tr class="${child ? 'subrow' : ''}"><td>${child ? '<span class="subtag">' + esc(s.size) + '</span> ' : ''}<b>${esc(child ? s.name : s.name)}</b></td><td class="muted">${esc(s.group || '')}</td><td class="right num">${money(s.price)}</td>
      ${owner ? `<td class="right num">${has ? shown(s.cost) : noCost}</td><td class="right num">${has ? shown(s.price - s.cost) : noCost}</td>` : ''}
      <td class="right">${stockCell(s)}</td>
      <td>${s.active ? '<span class="pill ok">On</span>' : '<span class="pill off">Off</span>'}</td>
      <td class="right" style="white-space:nowrap">${owner ? `<button class="btn small" data-act="stockIn" data-id="${s.id}">+ Stock</button> <button class="btn small" data-act="editSuit" data-id="${s.id}">Edit</button>` : ''}</td></tr>`;
    };
    const seenBase = new Set();
    const rows = list.map((s) => {
      if (!(s.base && s.size && SIZED.includes(s.group))) return rowOf(s, false);
      if (seenBase.has(s.base)) return '';
      seenBase.add(s.base);
      const sibs = list.filter((x) => x.base === s.base);
      const open = !!S.prices.open[s.base] || !!q;
      const cs = sibs.filter((x) => stockOf(x) !== null);
      const tot = cs.reduce((n, x) => n + x.stock, 0);
      const ps = sibs.map((x) => x.price);
      const lo = Math.min(...ps); const hi = Math.max(...ps);
      const costs = sibs.map((x) => x.cost);
      const sameCost = costs.every((c) => c !== null && c !== undefined && c === costs[0]);
      const stCell = !cs.length ? '<span class="muted small">not counted</span>' : (tot === 0 ? '<span class="pill bad">Out</span>' : `<b class="num">${tot}</b>${cs.some((x) => x.stock <= lowAt) ? ' <span class="pill warn">Low</span>' : ''}`);
      const head = `<tr class="grouprow"><td><button class="arrow ${open ? 'open' : ''}" data-act="invToggle" data-base="${esc(s.base)}" aria-label="Show sizes">&#9656;</button> <b>${esc(s.base)}</b> <span class="muted small">${sibs.length} sizes</span></td><td class="muted">${esc(s.group || '')}</td>
        <td class="right num">${lo === hi ? money(lo) : money(lo) + ' - ' + money(hi)}</td>
        ${owner ? `<td class="right num">${sameCost ? shown(costs[0]) : '<span class="muted small">varies</span>'}</td><td class="right num">${sameCost && lo === hi ? shown(lo - costs[0]) : '<span class="muted small">varies</span>'}</td>` : ''}
        <td class="right">${stCell}</td><td>${sibs.some((x) => x.active) ? '<span class="pill ok">On</span>' : '<span class="pill off">Off</span>'}</td>
        <td class="right" style="white-space:nowrap">${owner ? `<button class="btn small" data-act="editAllSizes" data-base="${esc(s.base)}">Edit all sizes</button>` : ''}</td></tr>`;
      return head + (open ? sibs.map((x) => rowOf(x, true)).join('') : '');
    }).join('');
    const log = owner && S.stock.log.length
      ? `<div class="card" style="margin-top:14px;padding:0;overflow:hidden"><div style="padding:12px 14px 6px"><h2>Recent stock changes</h2></div>
          <table><thead><tr><th>When</th><th>Suit</th><th class="right">Change</th><th class="right">Now</th><th>Why</th></tr></thead><tbody>
          ${S.stock.log.map((x) => `<tr><td class="num">${when(x.at)}</td><td>${esc(x.name)}</td><td class="right num"><span class="pill ${x.delta > 0 ? 'ok' : 'off'}">${x.delta > 0 ? '+' : ''}${x.delta}</span></td><td class="right num">${x.balance}</td><td class="muted">${esc(x.reason)}${x.by ? ' &middot; ' + esc(x.by) : ''}</td></tr>`).join('')}</tbody></table></div>`
      : '';
    return `<div class="stats" style="margin-bottom:12px">
        <div class="stat"><div class="k">Suits on sale</div><div class="v num">${all.filter((s) => s.active).length}</div></div>
        <div class="stat"><div class="k">Pieces in stock (counted suits)</div><div class="v num">${counted.length ? pieces : '-'}</div></div>
        <div class="stat"><div class="k">Running low</div><div class="v num" style="${lowN ? 'color:var(--warn)' : ''}">${counted.length ? lowN : '-'}</div></div>
        <div class="stat"><div class="k">Out of stock</div><div class="v num" style="${outN ? 'color:var(--danger)' : ''}">${counted.length ? outN : '-'}</div></div>
      </div>
      <div class="card row wrap" style="margin-bottom:12px">
        <div class="field-wrap" style="min-width:240px"><label class="field" for="pq">Search the suits</label><input id="pq" type="text" data-bind="prices.q" data-rerender="1" value="${esc(S.prices.q)}" placeholder="Suit name or group"></div>
        ${owner ? '<div style="align-self:flex-end" class="row wrap"><button class="btn primary" data-act="addSuit">Add a suit</button><button class="btn primary" data-act="addSizes">Add with sizes</button><button class="btn" data-act="pasteList">Paste a list</button><button class="btn" data-act="pasteStock">Paste stock counts</button>' + eyeBtn() + '</div>' : '<div class="muted small" style="align-self:flex-end">Only the owner can change prices and stock.</div>'}
      </div>
      <div class="card" style="padding:0;overflow:hidden"><table><thead><tr><th>Suit</th><th>Group</th><th class="right">Price</th>${owner ? '<th class="right">Cost</th><th class="right">Profit each</th>' : ''}<th class="right">In stock</th><th>Status</th><th></th></tr></thead>
      <tbody>${rows || `<tr><td colspan="${owner ? 8 : 5}" class="empty">No suits yet.</td></tr>`}</tbody></table></div>
      ${log}
      ${owner ? '<div class="muted small" style="margin-top:8px">Cost and profit stay hidden until you click the eye. A suit with an empty stock box is not counted and can always be sold. Counted suits go down with every sale and cannot be sold when they run out.</div>' : ''}`;
  }

  // ----- udhaar (owner): who owes money, and money received back -----
  function viewUdhaar() {
    const U = S.udhaar;
    const q = U.q.trim().toLowerCase();
    const qd = q.replace(/\D/g, '');
    const all = U.list ? U.list.customers : [];
    const list = all.filter((c) => !q || c.name.toLowerCase().includes(q) || (qd && c.phone.replace(/\D/g, '').includes(qd)));
    const rows = list.map((c) => `<tr class="click ${U.sel === c.key ? 'sel' : ''}" data-act="pickUdhaar" data-key="${esc(c.key)}">
      <td><b>${esc(c.name)}</b><div class="muted small">${esc(c.phone)}</div></td><td class="num">${c.lastAt ? when(c.lastAt) : ''}</td>
      <td class="right num"><b>${money(c.balance)}</b></td></tr>`).join('');
    const d = U.detail;
    let detail = '<div class="card empty">Pick a customer to see their bills and to record money they bring back.</div>';
    if (d) {
      const p = U.pay || { amount: '', method: S.settings.paymentMethods[0], note: '' };
      const methods = S.settings.paymentMethods.map((m) => `<button class="chip ${p.method === m ? 'on' : ''}" data-act="payMethod" data-v="${esc(m)}">${esc(m)}</button>`).join('');
      detail = `<div class="card">
        <div class="row between"><div><h2>${esc(d.name)}</h2><div class="muted small">${esc(d.phone)}</div></div>
          <div class="right"><div class="muted small">Owes</div><div style="font-size:24px;font-weight:700" class="num">${money(d.balance)}</div></div></div>
        <div class="stack" style="margin-top:12px">
          <label class="field" for="u-amt" style="margin:0">Money received now</label>
          <div class="row"><input id="u-amt" type="text" inputmode="numeric" data-bind="udhaar.pay.amount" data-kind="digits" data-rerender="1" data-enter="receiveUdhaar" value="${esc(p.amount)}" placeholder="Amount (Rs.)" aria-label="Amount received">
            <button class="btn" data-act="fullUdhaar">Full ${money(d.balance)}</button></div>
          <div class="chips">${methods}</div>
          <input id="u-note" type="text" data-bind="udhaar.pay.note" placeholder="Note (optional)" value="${esc(p.note)}" aria-label="Note">
          <button class="btn primary" data-act="receiveUdhaar" ${U.busy ? 'disabled' : ''}>${U.busy ? 'Saving...' : 'Receive money'}</button>
        </div>
        <h2 style="margin:16px 0 6px">Bills with udhaar</h2>
        <table><thead><tr><th>No.</th><th>Date</th><th class="right">Total</th><th class="right">Paid</th><th class="right">Left</th></tr></thead><tbody>
          ${d.billList.map((b) => `<tr><td class="num">${esc(b.invoice || pad4(b.no))}</td><td class="num" style="white-space:nowrap">${when(b.createdAt).split(' ')[0]}</td><td class="right num">${money(b.total)}</td><td class="right num">${money(b.paid)}</td><td class="right num"><b>${money(b.due)}</b></td></tr>`).join('')}</tbody></table>
        <h2 style="margin:16px 0 6px">Money received back</h2>
        ${d.payments.length ? `<table><tbody>${d.payments.slice().reverse().map((x) => `<tr><td class="num">${when(x.at)}</td><td>${esc(x.method)}${x.note ? ' <span class="muted small">' + esc(x.note) + '</span>' : ''}</td><td class="right num"><b>${money(x.amount)}</b></td></tr>`).join('')}</tbody></table>` : '<div class="muted small">Nothing received back yet.</div>'}
      </div>`;
    }
    return `<div class="split">
      <div>
        <div class="stats" style="margin-bottom:12px">
          <div class="stat"><div class="k">Total udhaar to collect</div><div class="v num">${U.list ? money(U.list.total) : '-'}</div></div>
          <div class="stat"><div class="k">Customers who owe</div><div class="v num">${U.list ? U.list.customers.length : '-'}</div></div>
        </div>
        <div class="card" style="margin-bottom:12px"><label class="field" for="uq">Find a customer by name or phone</label><input id="uq" type="text" data-bind="udhaar.q" data-rerender="1" value="${esc(U.q)}" placeholder="Name or phone"></div>
        <div class="card" style="padding:0;overflow:hidden"><table><thead><tr><th>Customer</th><th>Last activity</th><th class="right">Owes</th></tr></thead>
          <tbody>${rows || `<tr><td colspan="3" class="empty">${all.length ? 'No customer matches.' : 'Nobody owes anything.'}</td></tr>`}</tbody></table></div>
        <div class="muted small" style="margin-top:8px">Udhaar is never printed on the customer's receipt. To start one, choose Udhaar on the New bill screen.</div>
      </div>
      <div>${detail}</div>
    </div>`;
  }

  // ----- profit (owner, hidden until the eye is clicked) -----
  function viewProfit() {
    const on = S.reveal.on;
    const p = S.profit.data;
    const v = (n) => (on && p ? money(n) : DOTS);
    let diff = '';
    if (on && p) {
      const delta = p.profit - p.prev.profit;
      diff = p.prev.known ? `${delta >= 0 ? '+' : '-'}${money(Math.abs(delta))} compared with ${esc(p.prev.ym)}` : '';
    }
    const margin = on && p && p.sales > 0 ? Math.round((p.profit * 100) / p.sales) + '%' : on && p ? '-' : DOTS;
    const warn = on && p && p.unknown > 0
      ? `<div class="card" style="margin-top:12px;background:var(--warn-soft)"><b>${p.unknown} bill${p.unknown === 1 ? ' is' : 's are'} left out of the profit,</b> because a suit on ${p.unknown === 1 ? 'it' : 'them'} has no cost price.
          ${p.missingCost.length ? '<div class="small" style="margin-top:4px">Add a cost for: ' + p.missingCost.map(esc).join(', ') + '. Then new bills will count.</div>' : ''}</div>`
      : (on && p && p.missingCost.length ? `<div class="muted small" style="margin-top:8px">Suits with no cost price yet: ${p.missingCost.map(esc).join(', ')}.</div>` : '');
    return `<div class="card row between" style="margin-bottom:12px">
        <div class="muted">${on ? 'Figures are visible for a few seconds, then hide again.' : 'Profit is hidden. Click the eye to show it.'}</div>${eyeBtn()}</div>
      <div class="row wrap" style="margin-bottom:10px"><h2>${S.profit.day ? 'One day' : 'One month'}</h2>
        <input type="month" id="pmonth" data-bind="profit.month" data-profit="1" data-clearday="1" value="${esc(S.profit.month)}" style="width:170px" aria-label="Pick a month">
        <span class="muted">or a single day</span>
        <input type="date" id="pday" data-bind="profit.day" data-profit="1" value="${esc(S.profit.day)}" style="width:170px" aria-label="Pick a day">
        ${S.profit.day ? '<button class="btn small" data-act="profitMonth">Whole month</button>' : ''}</div>
      <div class="stats">
        <div class="stat"><div class="k">Profit</div><div class="v num">${v(p ? p.profit : 0)}</div><div class="muted small" style="margin-top:4px">${diff}</div></div>
        <div class="stat"><div class="k">Sales counted</div><div class="v num">${v(p ? p.sales : 0)}</div></div>
        <div class="stat"><div class="k">Cost of the suits</div><div class="v num">${v(p ? p.cost : 0)}</div></div>
        <div class="stat"><div class="k">Discounts given</div><div class="v num">${v(p ? p.discounts : 0)}</div></div>
        <div class="stat"><div class="k">Margin (profit out of sales)</div><div class="v num">${margin}</div></div>
      </div>
      ${warn}
      ${on && p && p.byCategory.length ? `<div class="card" style="padding:0;overflow:hidden;margin-top:12px"><table><thead><tr><th>Category</th><th class="right">Sold</th><th class="right">Sales</th><th class="right">Profit</th></tr></thead><tbody>
          ${p.byCategory.map((x) => `<tr><td>${esc(x.name)}</td><td class="right num">${x.qty}</td><td class="right num">${money(x.sales)}</td><td class="right num"><b>${money(x.profit)}</b></td></tr>`).join('')}</tbody></table></div>` : ''}
      ${on && p ? `<div class="split" style="margin-top:12px">
        <div class="card" style="padding:0;overflow:hidden"><table><thead><tr><th>Day</th><th class="right">Sales</th><th class="right">Cost</th><th class="right">Profit</th></tr></thead><tbody>
          ${p.byDay.map((x) => `<tr><td>${dayLabel(x.dateKey)}</td><td class="right num">${money(x.sales)}</td><td class="right num">${money(x.cost)}</td><td class="right num"><b>${money(x.profit)}</b></td></tr>`).join('') || '<tr><td colspan="4" class="empty">No sales this month.</td></tr>'}</tbody></table></div>
        <div class="card" style="padding:0;overflow:hidden"><table><thead><tr><th>Suit</th><th class="right">Sold</th><th class="right">Profit*</th></tr></thead><tbody>
          ${p.bySuit.map((x) => `<tr><td>${esc(x.name)}</td><td class="right num">${x.qty}</td><td class="right num">${money(x.profit)}</td></tr>`).join('') || '<tr><td colspan="3" class="empty">Nothing sold yet.</td></tr>'}</tbody></table></div>
      </div>
      <div class="muted small" style="margin-top:8px">Profit = what the customer paid after discount, minus the cost of the suits. Udhaar bills count on the day the bill is made. *Suit profit is before discounts.</div>` : ''}`;
  }

  // ----- sales (owner, hidden until the eye is clicked) -----
  function viewSales() {
    const on = S.reveal.on;
    const d = S.sales.day_data;
    const m = S.sales.month_data;
    const methods = on && d ? Object.entries(d.byMethod).map(([k, v]) => `<tr><td>${esc(k)}</td><td class="right num">${money(v)}</td></tr>`).join('') : '';
    let diff = '';
    if (on && m) {
      const delta = m.sales - m.prev.sales;
      const pct = m.prev.sales > 0 ? ` (${delta >= 0 ? '+' : ''}${Math.round((delta * 100) / m.prev.sales)}%)` : '';
      diff = `${delta >= 0 ? '+' : '-'}${money(Math.abs(delta))}${pct} compared with ${esc(m.prev.ym)}`;
    }
    return `<div class="card row between" style="margin-bottom:12px">
        <div class="muted">${on ? 'Figures are visible for a few seconds, then hide again.' : 'Sales are hidden. Click the eye to show them.'}</div>${eyeBtn()}</div>
      <div class="row wrap" style="margin-bottom:10px"><h2>One day</h2>
        <input type="date" id="sday" data-bind="sales.day" data-sales="1" value="${esc(S.sales.day)}" style="width:170px" aria-label="Pick a day">
        <button class="btn" data-act="dayPdf">Download this day (PDF)</button></div>
      <div class="card row wrap" style="margin-bottom:12px"><b>Several days (PDF)</b>
        <span class="muted">From</span><input type="date" id="rfrom" data-bind="sales.from" value="${esc(S.sales.from)}" style="width:160px" aria-label="From date">
        <span class="muted">to</span><input type="date" id="rto" data-bind="sales.to" value="${esc(S.sales.to)}" style="width:160px" aria-label="To date">
        <button class="btn primary" data-act="rangePdf">Download PDF</button></div>
      <div class="stats">
        <div class="stat"><div class="k">Sales</div><div class="v num">${on && d ? money(d.sales) : DOTS}</div></div>
        <div class="stat"><div class="k">Bills</div><div class="v num">${on && d ? d.bills : DOTS}</div></div>
        <div class="stat"><div class="k">Discounts given</div><div class="v num">${on && d ? money(d.discounts) : DOTS}</div></div>
        <div class="stat"><div class="k">Cancelled bills</div><div class="v num">${on && d ? d.cancelled : DOTS}</div></div>
      </div>
      ${on && d && methods ? `<div class="card" style="margin-top:12px"><h2 style="margin-bottom:6px">By payment method</h2><table><tbody>${methods}</tbody></table></div>` : ''}
      <div class="row wrap" style="margin:22px 0 10px"><h2>One month</h2>
        <input type="month" id="smonth" data-bind="sales.month" data-sales="1" value="${esc(S.sales.month)}" style="width:170px" aria-label="Pick a month"></div>
      <div class="stats">
        <div class="stat"><div class="k">Sales this month</div><div class="v num">${on && m ? money(m.sales) : DOTS}</div><div class="muted small" style="margin-top:4px">${diff}</div></div>
        <div class="stat"><div class="k">Bills</div><div class="v num">${on && m ? m.bills : DOTS}</div></div>
        <div class="stat"><div class="k">Last month (${on && m ? esc(m.prev.ym) : '--'})</div><div class="v num">${on && m ? money(m.prev.sales) : DOTS}</div></div>
      </div>
      ${on && m ? `<div class="split" style="margin-top:12px">
        <div class="card" style="padding:0;overflow:hidden"><table><thead><tr><th>Day</th><th class="right">Bills</th><th class="right">Sales</th></tr></thead><tbody>
          ${m.byDay.map((x) => `<tr><td>${dayLabel(x.dateKey)}</td><td class="right num">${x.bills}</td><td class="right num">${money(x.sales)}</td></tr>`).join('') || '<tr><td colspan="3" class="empty">No sales this month.</td></tr>'}</tbody></table></div>
        <div class="card" style="padding:0;overflow:hidden"><table><thead><tr><th>Best sellers</th><th class="right">Sold</th></tr></thead><tbody>
          ${m.topSuits.map((x) => `<tr><td>${esc(x.name)}</td><td class="right num">${x.qty}</td></tr>`).join('') || '<tr><td colspan="2" class="empty">Nothing sold yet.</td></tr>'}</tbody></table></div>
      </div>` : ''}`;
  }

  // ----- settings (owner) -----
  function emailCard() {
    const M2 = S.mail;
    if (!M2) return '';
    const st = M2.status || {};
    const tog = (k, label) => `<label class="row"><input type="checkbox" data-bind="mail.${k}" ${M2[k] ? 'checked' : ''}> ${label}</label>`;
    return `<div class="card"><h2>Email</h2><div class="stack" style="margin-top:10px">
      <div class="muted">${st.ready ? 'Email is set up. Codes and reports go only to the owner address below.' : 'Set this up once so a forgotten password can be reset by a 6-digit code, and the day\'s sales PDF can be emailed to you. The shop still works without internet; email waits until it is back.'}</div>
      <div class="row"><div class="field-wrap"><label class="field" for="e-to">Owner email (codes and reports go here)</label><input id="e-to" type="text" data-bind="mail.to" value="${esc(M2.to)}" autocomplete="off"></div>
        <div class="field-wrap"><label class="field" for="e-from">Sender Gmail (sends the emails)</label><input id="e-from" type="text" data-bind="mail.from" value="${esc(M2.from)}" autocomplete="off"></div></div>
      <div><label class="field" for="e-app">Gmail app password ${st.secretSet ? '(saved and locked; type a new one only to change it)' : '(16 letters, from your Google account)'}</label>${pwInput('e-app', 'mail.appPw', M2.appPw, { label: 'App password' })}</div>
      ${tog('resetCode', 'Allow a forgotten password to be reset by an emailed code')}
      ${tog('dailyPdf', 'Email the day\'s sales PDF every night')}
      ${tog('lowStock', 'Include items running low in that email')}
      ${tog('backupCopy', 'Email a compressed copy of the data every night (keep that email private)')}
      <div class="row"><div class="field-wrap" style="max-width:160px"><label class="field" for="e-at">Send at</label><input id="e-at" type="time" data-bind="mail.sendAt" value="${esc(M2.sendAt)}"></div>
        <div class="field-wrap"><label class="field" for="e-pw">Your owner password (to save)</label>${pwInput('e-pw', 'mail.ownerPw', M2.ownerPw, { enter: 'saveMail', label: 'Owner password' })}</div></div>
      <div class="err">${esc(M2.error || '')}</div>
      <div class="row wrap"><button class="btn primary" data-act="saveMail">Save email settings</button>
        <button class="btn" data-act="testMail" ${st.ready ? '' : 'disabled'}>Send a test email</button>
        <button class="btn" data-act="sendReportNow" ${st.ready ? '' : 'disabled'}>Send today's report now</button></div>
      <div class="muted small">Safety: the app password is locked by Windows for this user and never shown again. Codes are never saved, work once and expire in 10 minutes. After 5 wrong tries codes are blocked for 15 minutes.</div></div></div>`;
  }

  function viewSettings() {
    const f = S.form;
    if (!f) return '<div class="empty">Loading...</div>';
    const printers = S.printers || [];
    const info = S.info;
    const lb = info && info.lastBackup;
    const img = (key, label) => `<div class="row" style="margin-top:8px"><div style="width:110px"><b>${label}</b></div>
      ${S.settings[key] ? `<img class="imgprev" src="${esc(S.settings[key])}" alt="${label}">` : '<span class="muted small">None</span>'}
      <button class="btn small" data-act="pickImage" data-key="${key}">Choose picture</button>
      ${S.settings[key] ? `<button class="btn small" data-act="clearImage" data-key="${key}">Remove</button>` : ''}</div>`;
    return `<div style="max-width:780px">
      <div class="card"><h2>Shop details (printed on the receipt)</h2><div class="stack" style="margin-top:10px">
        <div><label class="field" for="f-shop">Shop name</label><input id="f-shop" type="text" data-bind="form.shopName" value="${esc(f.shopName)}"></div>
        <div><label class="field" for="f-addr">Address</label><input id="f-addr" type="text" data-bind="form.address" value="${esc(f.address)}"></div>
        <div class="row"><div class="field-wrap"><label class="field" for="f-ph">Phone</label><input id="f-ph" type="text" data-bind="form.phone" value="${esc(f.phone)}"></div>
          <div class="field-wrap"><label class="field" for="f-wa">WhatsApp number</label><input id="f-wa" type="text" data-bind="form.whatsapp" value="${esc(f.whatsapp)}"></div></div>
        <div><label class="field" for="f-ft">Thank-you line at the bottom of the receipt</label><input id="f-ft" type="text" data-bind="form.footer" value="${esc(f.footer)}"></div>
        <div class="row"><div style="width:150px"><label class="field" for="f-inv">Invoice letters</label><input id="f-inv" type="text" data-bind="form.invoicePrefix" value="${esc(f.invoicePrefix)}" maxlength="4" placeholder="BS"></div></div>
        ${img('logo', 'Logo')}${img('qr', 'WhatsApp QR')}
        <div><button class="btn primary" data-act="saveShop">Save shop details</button></div></div></div>

      <div class="card"><h2>Receipt printer</h2><div class="stack" style="margin-top:10px">
        <div class="row"><div class="field-wrap"><label class="field" for="f-pw">Paper width</label><select id="f-pw" data-bind="form.paperWidthMm" data-kind="number"><option value="80" ${Number(f.paperWidthMm) === 80 ? 'selected' : ''}>80 mm (wide roll)</option><option value="58" ${Number(f.paperWidthMm) === 58 ? 'selected' : ''}>58 mm (narrow roll)</option></select></div>
          <div class="field-wrap"><label class="field" for="f-pr">Printer</label><select id="f-pr" data-bind="form.printerName"><option value="">Windows default printer</option>
            ${printers.map((p) => `<option value="${esc(p.name)}" ${f.printerName === p.name ? 'selected' : ''}>${esc(p.displayName)}${p.isDefault ? ' (default)' : ''}</option>`).join('')}</select></div></div>
        <div class="row"><div class="field-wrap"><label class="field" for="f-off">Move the receipt sideways (mm, from -10 to 10). Use this only if it prints off-centre.</label><input id="f-off" type="text" inputmode="numeric" data-bind="form.receiptOffsetMm" data-kind="signed" value="${esc(f.receiptOffsetMm)}" style="max-width:120px"></div></div>
        <label class="row"><input type="checkbox" data-bind="form.silentPrint" ${f.silentPrint ? 'checked' : ''}> Print straight away, without asking each time</label>
        <div class="row"><button class="btn primary" data-act="savePrinter">Save printer settings</button><button class="btn" data-act="testPrint">Print a test receipt</button><button class="btn" data-act="testPreview">Preview</button></div></div></div>

      <div class="card"><h2>Discounts and payment methods</h2><div class="stack" style="margin-top:10px">
        <div class="row"><div class="field-wrap"><label class="field" for="f-dl">Largest discount staff can give (%)</label><input id="f-dl" type="text" inputmode="decimal" data-bind="form.discountLimitPct" data-kind="decimal" value="${esc(f.discountLimitPct)}"></div>
          <div class="field-wrap"><label class="field" for="f-pm">Payment methods (separate with commas)</label><input id="f-pm" type="text" data-bind="form.paymentMethodsText" value="${esc(f.paymentMethodsText)}"></div></div>
        <div class="row"><div class="field-wrap"><label class="field" for="f-ls">Mark a suit Low when this many or fewer are left</label><input id="f-ls" type="text" inputmode="numeric" data-bind="form.lowStockAt" data-kind="digits" value="${esc(f.lowStockAt)}" style="max-width:120px"></div></div>
        <label class="row"><input type="checkbox" data-bind="form.revealNeedsPassword" ${f.revealNeedsPassword ? 'checked' : ''}> Ask for the password before showing sales</label>
        <div><button class="btn primary" data-act="saveRules">Save</button></div></div></div>

      <div class="card"><h2>Program updates</h2><div class="stack" style="margin-top:10px">
        <div class="muted">Version <b>${esc((S.info && S.info.version) || '')}</b>. New versions are found automatically when the internet is on. You can also check now.</div>
        ${updLine()}
        <div class="row wrap"><button class="btn primary" data-act="checkUpdate">Check for updates</button>${S.upd && S.upd.status === 'ready' ? '<button class="btn success" data-act="installUpdate">Install the new version now</button>' : ''}</div></div></div>

      <div class="card"><h2>Backup</h2><div class="stack" style="margin-top:10px">
        <div class="muted">A copy of all data is saved on this computer every day and every time the program is closed. Turn on the nightly email copy in the Email card below for a copy that is safe even if this computer breaks.</div>
        <div class="row wrap"><button class="btn" data-act="backupNow">Back up now</button>
          <span class="${lb && lb.ok === false ? 'hint' : 'muted'}">${lb && lb.at ? (lb.ok ? 'Last backup: ' + when(lb.at) : esc(lb.error)) : 'No backup made yet in this session.'}</span></div></div></div>

      <div class="card"><h2>People who can log in</h2>
        <table style="margin-top:8px"><tbody>${(S.users || []).map((u) => `<tr><td><b>${esc(u.name)}</b> <span class="muted small">${esc(u.username)}</span></td><td>${u.role === 'owner' ? 'Owner' : 'Staff'}</td>
          <td>${u.active ? '<span class="pill ok">Active</span>' : '<span class="pill off">Off</span>'}</td>
          <td class="right"><button class="btn small" data-act="userPw" data-id="${u.id}">New password</button>
          ${u.role !== 'owner' ? `<button class="btn small" data-act="userToggle" data-id="${u.id}">${u.active ? 'Switch off' : 'Switch on'}</button>` : ''}</td></tr>`).join('')}</tbody></table>
        <div class="row wrap" style="margin-top:12px"><div class="field-wrap"><label class="field" for="nu-n">Staff name</label><input id="nu-n" type="text" data-bind="newUser.name" value="${esc(S.newUser.name)}"></div>
          <div class="field-wrap"><label class="field" for="nu-u">Username</label><input id="nu-u" type="text" data-bind="newUser.username" value="${esc(S.newUser.username)}"></div>
          <div class="field-wrap"><label class="field" for="nu-p">Password</label>${pwInput('nu-p', 'newUser.password', S.newUser.password, { label: 'Staff password' })}</div>
          <button class="btn primary" style="align-self:flex-end" data-act="addUser">Add staff</button></div></div>

      ${emailCard()}

      <div class="card"><h2>Forgot-password code</h2><div class="stack" style="margin-top:10px">
        <div class="muted">${S.recovery && S.recovery.exists ? 'A recovery code was made on ' + when(S.recovery.createdAt) + '. If the owner password is forgotten, choose <b>Forgot password?</b> on the log in screen and type the code.' : '<b style="color:var(--warn)">No recovery code yet.</b> Make one now and write it on paper. Without it, a forgotten password cannot be reset.'}</div>
        <div><button class="btn primary" data-act="recoveryAsk">${S.recovery && S.recovery.exists ? 'Make a new code' : 'Make a recovery code'}</button></div>
        <div class="muted small">A new code replaces the old one. Keep the paper away from the shop computer.</div></div></div>

      <div class="card"><h2>6-digit PIN</h2><div class="muted small" style="margin-top:4px">${S.user.hasPin ? 'A PIN is set. You can use it instead of the password to log in and to show the figures, and to reset a forgotten password from the login screen.' : 'Make a 6-digit PIN. It is quicker to type than the password. The password still works.'} Changing the PIN always needs your full password.</div>
        <div class="row wrap" style="margin-top:10px">
        <div class="field-wrap"><label class="field" for="n-pw">Your full password</label>${pwInput('n-pw', 'pin.pw', S.pin.pw, { label: 'Your full password' })}</div>
        <div class="field-wrap"><label class="field" for="n-a">New 6-digit PIN</label>${pwInput('n-a', 'pin.a', S.pin.a, { label: 'New PIN', digits: true })}</div>
        <div class="field-wrap"><label class="field" for="n-b">PIN again</label>${pwInput('n-b', 'pin.b', S.pin.b, { label: 'PIN again', digits: true })}</div>
        <button class="btn primary" style="align-self:flex-end" data-act="savePin">${S.user.hasPin ? 'Change PIN' : 'Save PIN'}</button>
        ${S.user.hasPin ? '<button class="btn danger" style="align-self:flex-end" data-act="removePinAsk">Remove PIN</button>' : ''}</div></div>

      <div class="card"><h2>Change my password</h2><div class="row wrap" style="margin-top:10px">
        <div class="field-wrap"><label class="field" for="p-o">Current password</label>${pwInput('p-o', 'pw.old', S.pw.old, { label: 'Current password' })}</div>
        <div class="field-wrap"><label class="field" for="p-a">New password</label>${pwInput('p-a', 'pw.a', S.pw.a, { label: 'New password' })}</div>
        <div class="field-wrap"><label class="field" for="p-b">New password again</label>${pwInput('p-b', 'pw.b', S.pw.b, { label: 'New password again' })}</div>
        <button class="btn primary" style="align-self:flex-end" data-act="changePw">Change</button></div></div>

      <div class="muted small" style="margin-top:14px">${info ? 'Version ' + esc(info.version) + ' &middot; Data file: ' + esc(info.dataFile) : ''}</div>
    </div>`;
  }

  // ----- dialogs -----
  function modalHtml() {
    const m = S.modal;
    if (S.done) {
      const d = S.done;
      const b = d.bill;
      const status = { printing: '<span class="muted">Printing...</span>', ok: '<span class="pill ok">Receipt printed</span>', skipped: '<span class="muted">Saved without printing.</span>', failed: `<span class="hint">The bill is saved, but it did not print: ${esc(d.error)}</span>` }[d.print];
      return `<div class="overlay"><div class="dialog" role="dialog" aria-label="Bill saved">
        <h2>Bill ${esc(b.invoice || pad4(b.no))} saved</h2><div class="stack">
          <div class="sum total"><span>Total</span><span class="num">${money(b.total)}</span></div>
          ${b.due > 0 ? `<div class="muted small right">${b.paid > 0 ? 'Paid now ' + money(b.paid) + ' (' + esc(b.method) + ')' : 'Nothing paid now'}</div><div class="big-change due num">Udhaar: ${money(b.due)}</div><div class="muted small right">${esc(b.customerName)} ${esc(b.customerPhone)}</div>`
            : isCash(b.method) ? `<div class="muted small right">Received ${money(b.received)}</div><div class="big-change num">Change: ${money(b.change)}</div>` : `<div class="muted">Paid by ${esc(b.method)}</div>`}
          <div>${status}</div>
          <div class="row"><button class="btn" data-act="printAgain" data-id="${b.id}" ${d.print === 'printing' ? 'disabled' : ''}>${d.print === 'failed' ? 'Try printing again' : 'Print again'}</button>
            <button class="btn primary grow" id="newbill" data-act="newbill" data-autofocus="1">New bill</button></div></div></div></div>`;
    }
    if (!m) return '';
    if (m.type === 'password') {
      return `<div class="overlay"><div class="dialog"><h2>Enter your password or PIN</h2><div class="stack">
        <div class="muted small">To show sales, profit and cost, please confirm it is you. You will not be asked again until the program is closed, locked or logged out.</div>
        ${pwInput('m-pw', 'modal.value', m.value || '', { enter: 'modalOk', autofocus: true, label: 'Password or PIN' })}
        <div class="err">${esc(m.error)}</div>
        <div class="row"><button class="btn" data-act="modalCancel">Cancel</button><button class="btn primary grow" data-act="modalOk">Show</button></div></div></div></div>`;
    }
    if (m.type === 'suit') {
      const groups = [...new Set(S.prices.all.map((s) => s.group).filter(Boolean))];
      return `<div class="overlay"><div class="dialog"><h2>${m.id ? 'Edit suit' : 'Add a suit'}</h2><div class="stack">
        <div><label class="field" for="m-name">Suit name (no company name needed)</label><input id="m-name" type="text" data-bind="modal.name" data-enter="modalOk" data-autofocus="1" value="${esc(m.name)}"></div>
        <div class="row"><div class="field-wrap"><label class="field" for="m-price">Selling price (Rs.)</label><input id="m-price" type="text" inputmode="numeric" data-bind="modal.price" data-kind="digits" data-enter="modalOk" value="${esc(m.price)}"></div>
          <div class="field-wrap"><label class="field" for="m-cost">Cost price (Rs.), for profit</label><input id="m-cost" type="${S.reveal.on ? 'text' : 'password'}" autocomplete="off" inputmode="numeric" data-bind="modal.cost" data-kind="digits" data-enter="modalOk" value="${esc(m.cost)}" placeholder="Optional"></div></div>
        <div class="row"><div class="field-wrap"><label class="field" for="m-group">Group (optional)</label><input id="m-group" list="groups" type="text" data-bind="modal.group" data-enter="modalOk" value="${esc(m.group)}"><datalist id="groups">${groups.map((g) => `<option value="${esc(g)}">`).join('')}</datalist></div>
          <div class="field-wrap"><label class="field" for="m-stock">In stock now</label><input id="m-stock" type="text" inputmode="numeric" data-bind="modal.stock" data-kind="digits" data-enter="modalOk" value="${esc(m.stock)}" placeholder="Empty = not counted"></div></div>
        ${m.base ? `<label class="row"><input type="checkbox" data-bind="modal.allSizes" ${m.allSizes ? 'checked' : ''}> Use this price and cost for all sizes of ${esc(m.base)}</label>` : ''}
        ${m.id ? `<label class="row"><input type="checkbox" data-bind="modal.active" ${m.active ? 'checked' : ''}> Show this suit when billing</label>` : ''}
        <div class="muted small">Changing a price or cost affects new bills only. Old bills keep the price and cost they were sold at. Without a cost price, profit for that suit stays unknown.</div>
        <div class="err">${esc(m.error)}</div>
        <div class="row"><button class="btn" data-act="modalCancel">Cancel</button><button class="btn primary grow" data-act="modalOk">Save</button></div>
        ${m.id ? '<div style="border-top:1px solid var(--line);padding-top:10px"><button class="btn danger" data-act="deleteSuitAsk">Delete this item</button></div>' : ''}</div></div></div>`;
    }
    if (m.type === 'deleteSuit') {
      return `<div class="overlay"><div class="dialog"><h2>Delete ${esc(m.name)}?</h2><div class="stack">
        <div class="muted small">This removes the item from the list for good. It only works for items that were <b>never sold</b>. An item that was already sold can only be hidden, so old bills stay correct.</div>
        ${m.base ? `<label class="row"><input type="checkbox" data-bind="modal.all" ${m.all ? 'checked' : ''}> Delete all sizes of ${esc(m.base)}</label>` : ''}
        ${pwInput('m-dpw', 'modal.value', m.value || '', { enter: 'modalOk', autofocus: true, label: 'Password' })}
        <div class="err">${esc(m.error)}</div>
        <div class="row"><button class="btn" data-act="modalCancel">Cancel</button><button class="btn danger grow" data-act="modalOk">Delete</button></div></div></div></div>`;
    }
    if (m.type === 'switch') {
      return `<div class="overlay"><div class="dialog"><h2>Switch account</h2><div class="stack">
        <div class="muted small">Pick who is using the computer now. Going from the owner to staff needs no password. Going to the owner needs the owner's password.</div>
        <div class="acclist">${m.list.map((a) => `<button class="accopt ${a.me ? 'on' : ''}" data-act="switchPick" data-id="${a.id}" data-role="${a.role}" ${a.me ? 'disabled' : ''}><span class="av">${esc(a.name.slice(0, 1).toUpperCase())}</span><span class="grow"><b>${esc(a.name)}</b><br><small>${a.role === 'owner' ? 'Owner' : 'Staff'}${a.me ? ' (you)' : ''}</small></span></button>`).join('')}</div>
        <div class="row"><button class="btn grow" data-act="modalCancel">Close</button></div></div></div></div>`;
    }
    if (m.type === 'switchPw') {
      return `<div class="overlay"><div class="dialog"><h2>Password for ${esc(m.name)}</h2><div class="stack">
        ${pwInput('m-spw', 'modal.value', m.value || '', { enter: 'modalOk', autofocus: true, label: 'Password' })}
        <div class="err">${esc(m.error)}</div>
        <div class="row"><button class="btn" data-act="modalCancel">Cancel</button><button class="btn primary grow" data-act="modalOk">Switch</button></div></div></div></div>`;
    }
    if (m.type === 'sizepick') {
      const order = ['S', 'M', 'L', 'XL', 'XXL'];
      const sibs = S.suits.filter((x) => x.base === m.base).sort((a, b) => order.indexOf(a.size) - order.indexOf(b.size));
      const inB = new Map(S.bill.lines.map((l) => [l.suitId, l.qty]));
      return `<div class="overlay"><div class="dialog"><h2>${esc(m.base)}: choose a size</h2><div class="stack">
        <div class="tiles" style="grid-template-columns:repeat(2,1fr)">${sibs.map((x) => {
          const st = stockOf(x);
          return `<button class="tile ${inB.has(x.id) ? 'in' : ''} ${st === 0 ? 'out' : ''}" data-act="pickSize" data-id="${x.id}" ${st === 0 ? 'disabled' : ''}><span class="nm">${esc(x.size)}</span><span><span class="pr num">${money(x.price)}</span><br><span class="stk ${st === 0 ? 'out' : ''}">${st === null ? '' : st === 0 ? 'Out of stock' : st + ' in stock'}</span></span>${inB.has(x.id) ? `<span class="qty">x${inB.get(x.id)}</span>` : ''}</button>`;
        }).join('')}</div>
        <div class="row"><button class="btn grow" data-act="modalCancel">Close</button></div></div></div></div>`;
    }
    if (m.type === 'sizes') {
      const cats = ['Kurtas', 'Waistcoats', 'Dress Coats'];
      return `<div class="overlay"><div class="dialog"><h2>${m.edit ? 'Edit all sizes' : 'Add with sizes'}</h2><div class="stack">
        <div><label class="field" for="m-base">Name (for example Kurta Black or Dress Coat Navy). Suits and shawls have no size, add them with Add a suit.</label><input id="m-base" type="text" data-bind="modal.base" data-autofocus="1" value="${esc(m.base)}" ${m.edit ? 'disabled' : ''}></div>
        ${m.edit ? '<div class="muted small">The price below is used for every size of this item. A size you leave empty keeps its current stock.</div>' : ''}<div class="chips">${cats.map((g) => `<button class="chip ${m.group === g ? 'on' : ''}" data-act="sizeCat" data-v="${g}">${g}</button>`).join('')}</div>
        <div class="row"><div class="field-wrap"><label class="field" for="m-sp">Selling price (Rs.)</label><input id="m-sp" type="text" inputmode="numeric" data-bind="modal.price" data-kind="digits" value="${esc(m.price)}"></div>
          <div class="field-wrap"><label class="field" for="m-sc">Cost price (Rs.)</label><input id="m-sc" type="${S.reveal.on ? 'text' : 'password'}" autocomplete="off" inputmode="numeric" data-bind="modal.cost" data-kind="digits" value="${esc(m.cost)}" placeholder="Optional"></div></div>
        <div class="muted small">How many pieces of each size are in the shop? Leave a size empty if you do not stock it.</div>
        <div class="row">${['S', 'M', 'L', 'XL', 'XXL'].map((z) => `<div class="field-wrap"><label class="field" for="m-z${z}">${z}</label><input id="m-z${z}" type="text" inputmode="numeric" data-bind="modal.z${z}" data-kind="digits" value="${esc(m['z' + z])}"></div>`).join('')}</div>
        <div class="err">${esc(m.error)}</div>
        <div class="row"><button class="btn" data-act="modalCancel">Cancel</button><button class="btn primary grow" data-act="modalOk">Save sizes</button></div></div></div></div>`;
    }
    if (m.type === 'clearBefore' || m.type === 'goLive') {
      const live = m.type === 'goLive';
      return `<div class="overlay"><div class="dialog"><h2>${live ? 'Start real sales?' : 'Delete test bills before a date'}</h2><div class="stack">
        <div class="muted small">${live ? 'After this, the Clear test data buttons are removed for good, so real bills can never be wiped by a slip. This cannot be undone.' : 'Bills made <b>before</b> this date are deleted and their pieces go back into stock. Bills from this date on are kept. A backup copy is made first.'}</div>
        ${live ? '' : `<div><label class="field" for="m-date">Delete bills before</label><input id="m-date" type="date" data-bind="modal.date" value="${esc(m.date)}"></div>
        <div><label class="field" for="m-word">Type CLEAR to confirm</label><input id="m-word" type="text" data-bind="modal.word" value="${esc(m.word)}"></div>`}
        ${pwInput('m-cpw', 'modal.value', m.value || '', { enter: 'modalOk', label: 'Password' })}
        <div class="err">${esc(m.error)}</div>
        <div class="row"><button class="btn" data-act="modalCancel">Cancel</button><button class="btn primary grow" data-act="modalOk">${live ? 'Start real sales' : 'Delete test bills'}</button></div></div></div></div>`;
    }
    if (m.type === 'paste') {
      return `<div class="overlay"><div class="dialog wide"><h2>Paste a list of suits</h2><div class="stack">
        <div class="muted small">One suit on each line, with its price. For example:<br><b>Navy Blue Suit, 4000</b><br><b>Black Suit 4500</b><br>With the cost price after the price: <b>Navy Blue Suit, 4000, 2800</b><br>A group can be added at the end: <b>White Suit, 3800, 2500, Plain</b>. A suit already in the list gets its price updated.</div>
        <textarea id="m-paste" rows="9" data-bind="modal.text" data-autofocus="1" placeholder="Navy Blue Suit, 4000">${esc(m.text)}</textarea>
        ${m.result ? `<div class="pill ok" style="align-self:flex-start">${m.result.added} added, ${m.result.updated} updated</div>${m.result.skipped.length ? `<div class="hint">These lines were skipped (no price found):<br>${m.result.skipped.map(esc).join('<br>')}</div>` : ''}` : ''}
        <div class="err">${esc(m.error)}</div>
        <div class="row"><button class="btn" data-act="modalCancel">${m.result ? 'Close' : 'Cancel'}</button><button class="btn primary grow" data-act="modalOk">Add to the price list</button></div></div></div></div>`;
    }
    if (m.type === 'return') return retWizard(m);
    if (m.type === 'retdone') return retDoneHtml(m);
    if (m.type === 'cancel') {
      return `<div class="overlay"><div class="dialog"><h2>Cancel bill ${pad4(m.no)}?</h2><div class="stack">
        <div class="muted small">The bill stays in the records, marked cancelled, and is taken out of the sales totals.</div>
        <div><label class="field" for="m-reason">Reason</label><input id="m-reason" type="text" data-bind="modal.reason" data-enter="modalOk" data-autofocus="1" value="${esc(m.reason)}"></div>
        <div class="err">${esc(m.error)}</div>
        <div class="row"><button class="btn" data-act="modalCancel">Keep the bill</button><button class="btn danger grow" data-act="modalOk">Cancel this bill</button></div></div></div></div>`;
    }
    if (m.type === 'userpw') {
      return `<div class="overlay"><div class="dialog"><h2>New password for ${esc(m.name)}</h2><div class="stack">
        ${pwInput('m-upw', 'modal.value', m.value || '', { enter: 'modalOk', autofocus: true, label: 'New password' })}
        <div class="err">${esc(m.error)}</div>
        <div class="row"><button class="btn" data-act="modalCancel">Cancel</button><button class="btn primary grow" data-act="modalOk">Save</button></div></div></div></div>`;
    }
    if (m.type === 'stockin') {
      return `<div class="overlay"><div class="dialog"><h2>Stock in: ${esc(m.name)}</h2><div class="stack">
        <div class="muted small">${m.now === null ? 'This suit is not counted yet. The number below becomes its first count.' : 'Now in stock: ' + m.now + '. The number below is added to it.'}</div>
        <div><label class="field" for="m-qty">How many came in?</label><input id="m-qty" type="text" inputmode="numeric" data-bind="modal.qty" data-kind="digits" data-enter="modalOk" data-autofocus="1" value="${esc(m.qty)}"></div>
        <div><label class="field" for="m-note">Note (optional)</label><input id="m-note" type="text" data-bind="modal.note" data-enter="modalOk" value="${esc(m.note)}" placeholder="For example: new delivery"></div>
        <div class="err">${esc(m.error)}</div>
        <div class="row"><button class="btn" data-act="modalCancel">Cancel</button><button class="btn primary grow" data-act="modalOk">Add to stock</button></div></div></div></div>`;
    }
    if (m.type === 'stockpaste') {
      return `<div class="overlay"><div class="dialog wide"><h2>Paste stock counts</h2><div class="stack">
        <div class="muted small">One suit on each line: the name, then how many are in the shop right now. For example:<br><b>Navy Blue Suit, 12</b><br><b>Black Suit 7</b><br>This sets the count for each suit (use it for the first count or a recount). Names must match the Inventory list.</div>
        <textarea id="m-paste" rows="9" data-bind="modal.text" data-autofocus="1" placeholder="Navy Blue Suit, 12">${esc(m.text)}</textarea>
        ${m.result ? `<div class="pill ok" style="align-self:flex-start">${m.result.updated} counted</div>${m.result.unknown.length ? `<div class="hint">Not in the list: ${m.result.unknown.map(esc).join(', ')}</div>` : ''}${m.result.skipped.length ? `<div class="hint">Skipped (no number): ${m.result.skipped.map(esc).join(', ')}</div>` : ''}` : ''}
        <div class="err">${esc(m.error)}</div>
        <div class="row"><button class="btn" data-act="modalCancel">${m.result ? 'Close' : 'Cancel'}</button><button class="btn primary grow" data-act="modalOk">Save the counts</button></div></div></div></div>`;
    }
    if (m.type === 'recoveryMake') {
      return `<div class="overlay"><div class="dialog"><h2>Make a recovery code</h2><div class="stack">
        <div class="muted small">Type your password to confirm. A new code replaces the old one, which then stops working.</div>
        ${pwInput('m-rpw', 'modal.value', m.value || '', { enter: 'modalOk', autofocus: true, label: 'Password' })}
        <div class="err">${esc(m.error)}</div>
        <div class="row"><button class="btn" data-act="modalCancel">Cancel</button><button class="btn primary grow" data-act="modalOk">Make the code</button></div></div></div></div>`;
    }
    if (m.type === 'clearTest') {
      return `<div class="overlay"><div class="dialog"><h2>Clear all test bills?</h2><div class="stack">
        <div class="muted small">This deletes <b>every bill</b>, udhaar payment and profit figure, and the next bill becomes number 1. Suits, prices, stock, settings and logins are kept. This cannot be undone. Take a backup first.</div>
        ${pwInput('m-cpw', 'modal.value', m.value || '', { enter: 'modalOk', autofocus: true, label: 'Password' })}
        <div class="err">${esc(m.error)}</div>
        <div class="row"><button class="btn" data-act="modalCancel">Cancel</button><button class="btn primary grow" data-act="modalOk">Delete all bills</button></div></div></div></div>`;
    }
    if (m.type === 'recovery') {
      return `<div class="overlay"><div class="dialog"><h2>Your recovery code</h2><div class="stack">
        <div class="codebox" id="rc-code">${esc(m.code)}</div>
        <div class="muted">Write this code on paper now and keep it safe, away from the shop computer. If the owner password is ever forgotten, choose <b>Forgot password?</b> on the log in screen and type this code. It is shown only this once.</div>
        <button class="btn primary big" data-act="modalCancel">I have written it down</button></div></div></div>`;
    }
    if (m.type === 'preview') {
      return `<div class="overlay"><div class="dialog"><h2>Receipt preview</h2><iframe class="receipt-frame" sandbox="" srcdoc="${esc(m.html)}" title="Receipt preview"></iframe>
        <div class="row" style="margin-top:12px"><button class="btn primary grow" data-act="modalCancel">Close</button></div></div></div>`;
    }
    if (m.type === 'confirm') {
      return `<div class="overlay"><div class="dialog"><h2>${esc(m.title)}</h2><div class="stack"><div class="muted">${esc(m.text)}</div>
        <div class="row"><button class="btn" data-act="modalCancel">No</button><button class="btn primary grow" data-act="modalOk">${esc(m.yes)}</button></div></div></div></div>`;
    }
    return '';
  }

  // ---------- drawing ----------
  function render() {
    const root = document.getElementById('app');
    if (!root) return;
    const active = document.activeElement;
    const keep = active && active.id ? { id: active.id, s: active.selectionStart, e: active.selectionEnd, inOverlay: !!active.closest('.overlay') } : null;
    const scrolls = {};
    root.querySelectorAll('[data-keep-scroll]').forEach((el) => { scrolls[el.dataset.keepScroll] = el.scrollTop; });
    const contentScroll = root.querySelector('.content') ? root.querySelector('.content').scrollTop : 0;

    let html;
    if (!S.user) html = viewLogin();
    else {
      const views = { dashboard: viewDashboard, ledger: viewLedger, billing: viewBilling, bills: viewBills, returns: viewReturns, inventory: viewInventory, udhaar: viewUdhaar, profit: viewProfit, sales: viewSales, settings: viewSettings };
      html = shell(views[S.view]());
    }
    html += modalHtml();
    if (S.toast) html += `<div class="toast ${S.toast.kind === 'error' ? 'error' : ''}" role="status">${esc(S.toast.msg)}</div>`;
    root.innerHTML = html;

    root.querySelectorAll('[data-keep-scroll]').forEach((el) => { if (scrolls[el.dataset.keepScroll] !== undefined) el.scrollTop = scrolls[el.dataset.keepScroll]; });
    const content = root.querySelector('.content');
    if (content) content.scrollTop = contentScroll;

    // Keep the cursor where the person was typing. If a dialog is open, the dialog gets the focus, not the page behind it.
    const overlay = root.querySelector('.overlay');
    let restored = false;
    if (keep && (!overlay || keep.inOverlay)) {
      const el = document.getElementById(keep.id);
      if (el) {
        el.focus();
        try { if (keep.s !== null && keep.s !== undefined) el.setSelectionRange(keep.s, keep.e); } catch (e) { /* number inputs have no caret */ }
        restored = true;
      }
    }
    if (!restored) {
      const af = root.querySelector('.overlay [data-autofocus]') || (overlay ? null : root.querySelector('[data-autofocus]'));
      if (af) af.focus();
    }
  }

  // ---------- actions ----------
  const ACT = {
    nav: (el) => go(el.dataset.view),
    async login() {
      const L = S.login;
      try {
        const user = await call('login', L.username, L.password);
        L.password = ''; L.error = '';
        await afterLogin(user);
      } catch (e) { L.error = e.message; L.password = ''; render(); }
    },
    async setup() {
      const L = S.login;
      if (L.password !== L.password2) { L.error = 'The two passwords are not the same.'; render(); return; }
      try {
        const user = await call('setupOwner', { name: L.name, password: L.password });
        const rc = await call('createRecoveryCode', L.password);
        S.status.needsSetup = false;
        S.status.hasRecovery = true;
        S.login = freshLogin();
        S.showPw = {};
        await afterLogin(user);
        S.modal = { type: 'recovery', code: rc.code };
        render();
      } catch (e) { L.error = e.message; render(); }
    },
    forgotGo() { S.login = { ...freshLogin(), mode: 'forgot' }; S.showPw = {}; render(); },
    pinMethod() { S.login.method = 'pin'; S.login.error = ''; S.login.code = ''; S.login.password = ''; S.login.password2 = ''; render(); },
    paperMethod() { S.login.method = 'paper'; S.login.error = ''; S.login.code = ''; render(); },
    emailMethod() { S.login.method = 'email'; S.login.error = ''; S.login.code = ''; render(); },
    async sendEmailCode() {
      const L = S.login;
      if (L.busy) return;
      L.busy = true; L.error = ''; render();
      try { await call('requestEmailCode'); L.codeSent = true; L.code = ''; } catch (e) { L.error = e.message; }
      L.busy = false; render();
    },
    async resetPinPw() {
      const L = S.login;
      if (L.busy) return;
      if (!/^\d{6}$/.test(L.code || '')) { L.error = 'The PIN is 6 digits.'; render(); return; }
      if (L.password !== L.password2) { L.error = 'The two new passwords are not the same.'; render(); return; }
      L.busy = true; L.error = ''; render();
      try {
        await call('resetWithPin', L.username, L.code, L.password);
        S.login = freshLogin(); S.showPw = {};
        render(); toast('Password changed. Log in with the new password.');
        return;
      } catch (e) { L.error = e.message; L.busy = false; }
      render();
    },
    async savePin() {
      const P = S.pin;
      if (!/^\d{6}$/.test(P.a || '')) { toast('The PIN must be exactly 6 digits.'); return; }
      if (P.a !== P.b) { toast('The two PINs are not the same.'); return; }
      await call('setPin', P.pw, P.a);
      S.pin = { pw: '', a: '', b: '' };
      S.user = { ...S.user, hasPin: true };
      toast('PIN saved. You can now log in or confirm with the PIN or the password.');
      render();
    },
    async removePinAsk() {
      await call('removePin', S.pin.pw);
      S.pin = { pw: '', a: '', b: '' };
      S.user = { ...S.user, hasPin: false };
      toast('PIN removed.');
      render();
    },
    async resetEmailPw() {
      const L = S.login;
      if (L.busy) return;
      if (!/^\d{6}$/.test(L.code || '')) { L.error = 'Type the 6-digit code from the email.'; render(); return; }
      if (L.password !== L.password2) { L.error = 'The two new passwords are not the same.'; render(); return; }
      L.busy = true; L.error = ''; render();
      try {
        await call('resetWithEmailCode', L.code, L.password);
        S.login = freshLogin(); S.showPw = {};
        render(); toast('Password changed. Log in with the new password.');
        return;
      } catch (e) { L.error = e.message; L.busy = false; }
      render();
    },
    backToLogin() { S.login = freshLogin(); S.showPw = {}; render(); },
    async resetPw() {
      const L = S.login;
      if (L.busy) return;
      if (!L.code.trim()) { L.error = 'Type the recovery code.'; render(); return; }
      if (L.password !== L.password2) { L.error = 'The two new passwords are not the same.'; render(); return; }
      L.busy = true; L.error = ''; render();
      try {
        const r = await call('resetWithRecovery', L.code, L.password);
        S.login = { ...freshLogin(), mode: 'newcode', newCode: r.code };
        S.showPw = {};
      } catch (e) { L.error = e.message; L.busy = false; }
      render();
    },
    codeDone() { S.login = freshLogin(); S.showPw = {}; render(); },
    pwtoggle(el) {
      const id = el.dataset.for;
      S.showPw[id] = !S.showPw[id];
      render();
      const input = document.getElementById(id);
      if (input) { input.focus(); const n = input.value.length; try { input.setSelectionRange(n, n); } catch (e) { /* ignore */ } }
    },
    clearTestAsk() { S.modal = { type: 'clearTest', value: '', error: '' }; S.showPw = {}; render(); },
    recoveryAsk() { S.modal = { type: 'recoveryMake', value: '', error: '' }; S.showPw = {}; render(); },
    stockIn(el) {
      const s = S.prices.all.find((x) => x.id === Number(el.dataset.id));
      S.modal = { type: 'stockin', id: s.id, name: s.name, now: stockOf(s), qty: '', note: '', error: '' };
      render();
    },
    pasteStock() { S.modal = { type: 'stockpaste', text: '', result: null, error: '' }; render(); },
    async rangePdf() {
      if (S.settings.revealNeedsPassword && !S.reveal.unlocked) { S.modal = { type: 'password', error: '', after: 'rangePdf' }; render(); return; }
      const r = await call('rangeReportPdf', S.sales.from || todayKey(), S.sales.to || todayKey());
      toast('Saved: ' + r.file);
    },
    async dayPdf() {
      if (S.settings.revealNeedsPassword && !S.reveal.unlocked) { S.modal = { type: 'password', error: '', after: 'dayPdf' }; render(); return; }
      const r = await call('dailyReportPdf', S.sales.day || todayKey());
      toast('Saved: ' + r.file);
    },
    async logout() {
      await call('logout');
      clearTimeout(S.reveal.timer);
      S.reveal = { on: false, today: null, timer: null, unlocked: false };
      S.user = null; S.bill = null; S.done = null; S.modal = null; S.form = null; S.showPw = {};
      S.login = freshLogin();
      S.status = await call('status');
      render();
    },
    eye: () => toggleReveal(),

    tile: (el) => addSuit(Number(el.dataset.id)),
    async switchOpen() { S.modal = { type: 'switch', list: await call('listAccounts') }; render(); },
    async switchPick(el) {
      const id = Number(el.dataset.id);
      const a = S.modal.list.find((x) => x.id === id);
      if (S.user.role === 'owner' && a.role !== 'owner') { const u = await call('switchAccount', id, ''); await doSwitched(u); return; }
      S.modal = { type: 'switchPw', id, name: a.name, value: '', error: '' }; S.showPw = {}; render();
    },
    ddToggle(el) { S.dd = S.dd === el.dataset.base ? null : el.dataset.base; render(); },
    ddPick(el) { S.sizeSel[el.dataset.base] = Number(el.dataset.id); S.dd = null; render(); },
    tileGroup(el) { S.modal = { type: 'sizepick', base: el.dataset.base }; render(); },
    pickSize(el) { S.modal = null; addSuit(Number(el.dataset.id)); },
    group: (el) => { S.group = el.dataset.v; render(); },
    searchEnter() {
      const q = S.search.trim().toLowerCase();
      const list = S.suits.filter((s) => (S.group === 'All' || s.group === S.group) && (!q || s.name.toLowerCase().includes(q)));
      if (list.length === 1) { S.search = ''; addSuit(list[0].id); }
      else toast(list.length ? 'More than one suit matches. Tap the one you want.' : 'No suit matches this search.', 'error');
    },
    qplus(el) {
      const l = S.bill.lines.find((x) => x.suitId === Number(el.dataset.id));
      if (l && l.qty < maxQty(l.suitId)) l.qty++;
      else if (l) toast(`Only ${maxQty(l.suitId)} of ${l.name} in stock.`, 'error');
      render();
    },
    qminus(el) { const l = S.bill.lines.find((x) => x.suitId === Number(el.dataset.id)); if (l && l.qty > 1) l.qty--; render(); },
    rm(el) { S.bill.lines = S.bill.lines.filter((x) => x.suitId !== Number(el.dataset.id)); render(); },
    clearBill() {
      S.modal = { type: 'confirm', title: 'Clear this bill?', text: 'All suits on the bill will be removed.', yes: 'Clear it', then: () => { S.bill = newBill(); } };
      render();
    },
    dchip(el) { S.bill.discType = 'pct'; S.bill.discVal = el.dataset.v; render(); },
    dtype(el) { S.bill.discType = el.dataset.v; render(); },
    method(el) { S.bill.method = el.dataset.v; if (!isCash(S.bill.method) && !S.bill.credit) S.bill.received = ''; render(); },
    credit(el) { S.bill.credit = !!el.dataset.v; S.bill.received = ''; render(); },
    exact() { const c = billCalc(); if (c.t) { S.bill.received = String(c.t.total); render(); } },
    save: (el) => saveBill(!!el.dataset.print),
    saveEnter() { const c = billCalc(); if (c.ok && !S.saving) saveBill(true); },
    newbill() { S.done = null; S.bill = newBill(); render(); const s = $('#search'); if (s) s.focus(); },
    printAgain: (el) => doPrint(Number(el.dataset.id)),

    pickBill(el) { S.bills.sel = Number(el.dataset.id); S.bills.preview = null; render(); },
    async reprint(el) { await call('printBill', Number(el.dataset.id)); toast('Sent to the printer.'); await loadBills(); },
    async previewBill(el) {
      if (S.bills.preview) { S.bills.preview = null; render(); return; }
      S.bills.preview = await call('receiptHtml', Number(el.dataset.id));
      render();
    },
    async pdfBill(el) { const r = await call('exportReceiptPdf', Number(el.dataset.id)); toast('Saved: ' + r.file); },
    cancelAsk(el) {
      const b = S.bills.list.find((x) => x.id === Number(el.dataset.id));
      S.modal = { type: 'cancel', id: b.id, no: b.invoice || b.no, reason: '', error: '' };
      render();
    },

    deleteSuitAsk() { const m = S.modal; S.modal = { type: 'deleteSuit', id: m.id, name: m.name, base: m.base || '', all: false, value: '', error: '' }; S.showPw = {}; render(); },
    async checkUpdate() { S.upd = { status: 'checking' }; render(); try { S.upd = await call('checkUpdate'); } catch (e) { S.upd = { status: 'error' }; } render(); },
    async installUpdate() { await call('installUpdate'); },
    invToggle(el) { const b = el.dataset.base; S.prices.open[b] = !S.prices.open[b]; render(); },
    editAllSizes(el) {
      const base = el.dataset.base;
      const sibs = S.prices.all.filter((x) => x.base === base);
      if (!sibs.length) return;
      const f = sibs[0];
      const m = { type: 'sizes', edit: true, base, group: f.group, price: String(f.price), cost: f.cost === null || f.cost === undefined ? '' : String(f.cost), zS: '', zM: '', zL: '', zXL: '', zXXL: '', error: '' };
      for (const x of sibs) m['z' + x.size] = x.stock === null || x.stock === undefined ? '' : String(x.stock);
      S.modal = m; render();
    },
    addSizes() { S.modal = { type: 'sizes', base: '', group: 'Kurtas', price: '', cost: '', zS: '', zM: '', zL: '', zXL: '', zXXL: '', error: '' }; render(); },
    sizeCat(el) { S.modal.group = el.dataset.v; render(); },
    profitMonth() { S.profit.day = ''; safe(async () => { if (S.reveal.on) await loadProfit(); render(); }); },
    async saveMail() {
      const m = S.mail;
      m.error = '';
      try {
        await call('saveEmailSettings', { to: m.to, from: m.from, resetCode: !!m.resetCode, dailyPdf: !!m.dailyPdf, lowStock: !!m.lowStock, backupCopy: !!m.backupCopy, sendAt: m.sendAt }, m.ownerPw || '');
        if (m.appPw) await call('saveEmailPassword', m.appPw, m.ownerPw || '');
        m.appPw = ''; m.ownerPw = '';
        await loadMail();
        toast('Email settings saved.');
      } catch (e) { m.error = e.message; }
      render();
    },
    async testMail() { toast('Sending...'); await call('testEmail'); toast('Test email sent. Check the owner inbox.'); },
    async sendReportNow() { toast('Sending...'); await call('sendReportNow'); toast('Report sent.'); },
    clearBeforeAsk() { S.modal = { type: 'clearBefore', value: '', date: todayKey(), word: '', error: '' }; S.showPw = {}; render(); },
    goLiveAsk() { S.modal = { type: 'goLive', value: '', error: '' }; S.showPw = {}; render(); },
    addSuit() { S.modal = { type: 'suit', id: null, name: '', price: '', cost: '', stock: '', group: '', active: true, error: '' }; render(); },
    editSuit(el) {
      const s = S.prices.all.find((x) => x.id === Number(el.dataset.id));
      S.modal = { type: 'suit', id: s.id, name: s.name, price: String(s.price), cost: s.cost === null || s.cost === undefined ? '' : String(s.cost), stock: stockOf(s) === null ? '' : String(s.stock), group: s.group || '', active: s.active, base: s.base || '', allSizes: !!s.base, error: '' };
      render();
    },
    async pickUdhaar(el) {
      S.udhaar.sel = el.dataset.key;
      S.udhaar.detail = await call('udhaarCustomer', S.udhaar.sel);
      S.udhaar.pay = { amount: '', method: S.settings.paymentMethods[0], note: '', uid: uuid() };
      render();
    },
    payMethod(el) { S.udhaar.pay.method = el.dataset.v; render(); },
    fullUdhaar() { S.udhaar.pay.amount = String(S.udhaar.detail.balance); render(); },
    async receiveUdhaar() {
      const U = S.udhaar;
      if (U.busy || !U.detail) return;
      const amount = Number(U.pay.amount);
      if (!U.pay.amount || !Number.isInteger(amount) || amount < 1) { toast('Enter the amount received.', 'error'); return; }
      if (amount > U.detail.balance) { toast(`This customer owes only ${money(U.detail.balance)}.`, 'error'); return; }
      U.busy = true; render();
      try {
        const r = await call('receiveUdhaar', { uid: U.pay.uid, customerKey: U.sel, amount, method: U.pay.method, note: U.pay.note });
        if (r.balance <= 0) { U.sel = null; U.detail = null; U.pay = null; } else U.pay = { amount: '', method: U.pay.method, note: '', uid: uuid() };
        await loadUdhaar();
        toast(`Received ${money(amount)}. ${r.balance > 0 ? 'Still owes ' + money(r.balance) + '.' : 'Nothing left to pay.'}`);
      } finally { U.busy = false; render(); }
    },
    pasteList() { S.modal = { type: 'paste', text: '', result: null, error: '' }; render(); },

    async returnStart(el) {
      const info = await call('returnableBill', Number(el.dataset.id));
      S.suits = await call('listSuits', {});
      const open = info.lines.filter((l) => l.left > 0);
      const methods = S.settings.paymentMethods;
      S.showPw = {};
      S.modal = { type: 'return', info, qtys: open.length === 1 && open[0].left > 0 ? { [open[0].idx]: 1 } : {}, reason: '', reasonText: '', mode: 'return', restock: true, refundMethod: methods[0], payMethod: methods[0], received: '', newLines: [], newQ: '', secret: '', uid: uuid(), error: '', busy: false };
      render();
    },
    retQty(el) { const m = S.modal; const l = m.info.lines[Number(el.dataset.idx)]; m.qtys[l.idx] = Math.max(0, Math.min(l.left, (m.qtys[l.idx] || 0) + Number(el.dataset.d))); render(); },
    retReason(el) { S.modal.reason = el.dataset.v; render(); },
    retMode(el) { S.modal.mode = el.dataset.v; render(); },
    retPayM(el) { S.modal.payMethod = el.dataset.v; render(); },
    retRefM(el) { S.modal.refundMethod = el.dataset.v; render(); },
    retNewAdd(el) { const m = S.modal; const id = Number(el.dataset.id); const n = m.newLines.find((x) => x.suitId === id); if (n) n.qty += 1; else m.newLines.push({ suitId: id, qty: 1 }); m.newQ = ''; render(); },
    retNewQty(el) { const m = S.modal; const id = Number(el.dataset.id); const n = m.newLines.find((x) => x.suitId === id); if (!n) return; n.qty += Number(el.dataset.d); if (n.qty < 1) m.newLines = m.newLines.filter((x) => x !== n); render(); },
    async retSubmit() {
      const m = S.modal;
      if (!m || m.busy) return;
      const c = retCalc(m);
      const items = m.info.lines.filter((l) => (m.qtys[l.idx] || 0) > 0).map((l) => ({ lineIndex: l.idx, qty: m.qtys[l.idx] }));
      const fail = (t) => { m.error = t; render(); };
      if (!items.length) return fail('Choose what is coming back.');
      const reason = m.reason === 'Other' ? m.reasonText.trim() : m.reason;
      if (!reason) return fail('Choose or write the reason.');
      if (c.exch && !m.newLines.length) return fail('Choose the new cloth, or switch to Money back.');
      if (!m.secret) return fail('The owner must approve: enter the owner password or PIN.');
      const payload = { uid: m.uid, billId: m.info.bill.id, items, reason, restock: m.restock, refundMethod: m.refundMethod, secret: m.secret };
      if (c.exch) payload.exchange = { lines: m.newLines.map((n) => ({ suitId: n.suitId, qty: n.qty })), method: c.pay > 0 ? m.payMethod : undefined, received: c.pay > 0 && isCash(m.payMethod) ? (m.received === '' ? '' : Number(m.received)) : undefined };
      m.busy = true; m.error = ''; render();
      try {
        const res = await call('createReturn', payload);
        S.modal = { type: 'retdone', res };
        S.suits = await call('listSuits', {});
        if (S.view === 'returns') { S.ret.found = null; await loadReturns(); S.ret.sel = res.record.id; }
        if (S.view === 'bills') await loadBills();
        render();
      } catch (e) { m.busy = false; m.secret = ''; m.error = e.message; render(); }
    },
    retDone() { S.modal = null; render(); },
    async retFind() { S.ret.found = await call('searchBills', { text: S.ret.find, status: 'paid', limit: 8 }); render(); },
    pickReturn(el) { S.ret.sel = Number(el.dataset.id); render(); },
    async printReturnSlip(el) { await call('printReturn', Number(el.dataset.id)); toast('Sent to the printer.'); },
    async printNewBill(el) { await call('printBill', Number(el.dataset.id)); toast('Sent to the printer.'); },
    async openBillFromRet(el) { S.bills.sel = Number(el.dataset.id); S.bills.text = ''; S.bills.from = ''; S.bills.to = ''; S.bills.state = ''; await go('bills'); },
    modalCancel() { S.modal = null; render(); },
    async modalOk() {
      const m = S.modal;
      if (!m) return;
      try {
        if (m.type === 'password') {
          const ok = await call('verifyPassword', m.value || '');
          if (!ok) { m.error = 'Wrong password.'; m.value = ''; render(); return; }
          S.reveal.unlocked = true;
          S.modal = null;
          await doReveal();
          if (m.after === 'dayPdf') await ACT.dayPdf();
          if (m.after === 'rangePdf') await ACT.rangePdf();
        } else if (m.type === 'stockin') {
          if (!m.qty) { m.error = 'Enter how many came in.'; render(); return; }
          await call('addStock', { suitId: m.id, qty: Number(m.qty), note: m.note });
          S.modal = null;
          await reloadSuits();
          S.stock.log = await call('listStockLog', 30);
          toast('Stock added.');
        } else if (m.type === 'stockpaste') {
          if (m.result) { S.modal = null; render(); return; }
          m.result = await call('importStock', m.text);
          await reloadSuits();
          S.stock.log = await call('listStockLog', 30);
          m.error = '';
          render();
        } else if (m.type === 'clearTest') {
          const r = await call('clearTestData', m.value || '');
          S.modal = null;
          S.showPw = {};
          await reloadSuits();
          toast(r.removed + ' bills removed. You can start fresh.');
        } else if (m.type === 'recoveryMake') {
          const r = await call('createRecoveryCode', m.value || '');
          S.recovery = await call('recoveryInfo');
          S.modal = { type: 'recovery', code: r.code };
          S.showPw = {};
          render();
        } else if (m.type === 'suit') {
          await call('saveSuit', { id: m.id, name: m.name, price: m.price === '' ? 0 : Number(m.price), cost: m.cost === '' ? '' : Number(m.cost), stock: m.stock === '' ? '' : Number(m.stock), group: m.group, active: m.active });
          if (m.base && m.allSizes) await call('setBasePrice', m.base, m.price === '' ? 0 : Number(m.price), m.cost === '' ? '' : Number(m.cost));
          S.modal = null;
          await reloadSuits();
          toast('Saved.');
        } else if (m.type === 'deleteSuit') {
          const r = await call('deleteSuit', m.id, m.value || '', !!m.all);
          S.modal = null; S.showPw = {};
          await reloadSuits();
          toast(r.removed + (r.removed === 1 ? ' item deleted.' : ' items deleted.'));
        } else if (m.type === 'switchPw') {
          const u = await call('switchAccount', m.id, m.value || '');
          await doSwitched(u);
        } else if (m.type === 'sizes') {
          const sizes = {};
          for (const z of ['S', 'M', 'L', 'XL', 'XXL']) if (m['z' + z] !== '' && m['z' + z] !== undefined) sizes[z] = Number(m['z' + z]);
          const r = await call('saveSuitSizes', { base: m.base, group: m.group, price: m.price === '' ? 0 : Number(m.price), cost: m.cost === '' ? '' : Number(m.cost), sizes });
          S.modal = null;
          await reloadSuits();
          toast(r.added + ' sizes added' + (r.updated ? ', ' + r.updated + ' updated' : '') + '.');
        } else if (m.type === 'clearBefore') {
          if (m.word !== 'CLEAR') throw new Error('Type the word CLEAR to confirm.');
          const r = await call('clearTestBefore', m.value || '', m.date);
          S.modal = null; S.showPw = {};
          await reloadSuits();
          toast(r.removed + ' test bills removed.');
        } else if (m.type === 'goLive') {
          await call('startRealSales', m.value || '');
          S.settings = await call('getSettings'); S.form = { ...S.settings, paymentMethodsText: S.settings.paymentMethods.join(', ') };
          S.modal = null; S.showPw = {};
          toast('Real sales have started. Test clearing is now off.');
        } else if (m.type === 'paste') {
          if (m.result) { S.modal = null; render(); return; }
          m.result = await call('importSuits', m.text);
          await reloadSuits();
          m.error = '';
          render();
        } else if (m.type === 'cancel') {
          await call('cancelBill', m.id, m.reason);
          S.modal = null;
          S.bills.preview = null;
          await loadBills();
          toast('Bill cancelled.');
        } else if (m.type === 'userpw') {
          await call('saveUser', { ...m.user, password: m.value });
          S.modal = null;
          toast('Password changed.');
        } else if (m.type === 'confirm') {
          S.modal = null;
          m.then();
          render();
        }
      } catch (e) { m.error = e.message; render(); }
    },

    async saveShop() {
      const f = S.form;
      S.settings = await call('saveSettings', { shopName: f.shopName, address: f.address, phone: f.phone, whatsapp: f.whatsapp, footer: f.footer, invoicePrefix: f.invoicePrefix });
      S.form.invoicePrefix = S.settings.invoicePrefix;
      toast('Saved.'); render();
    },
    async savePrinter() {
      const f = S.form;
      S.settings = await call('saveSettings', { paperWidthMm: Number(f.paperWidthMm), printerName: f.printerName, silentPrint: f.silentPrint, receiptOffsetMm: f.receiptOffsetMm === '' || f.receiptOffsetMm === '-' ? 0 : Number(f.receiptOffsetMm) });
      toast('Saved.'); render();
    },
    async saveRules() {
      const f = S.form;
      S.settings = await call('saveSettings', { discountLimitPct: Number(f.discountLimitPct), paymentMethods: f.paymentMethodsText, revealNeedsPassword: f.revealNeedsPassword, lowStockAt: f.lowStockAt === '' ? 0 : Number(f.lowStockAt) });
      if (!S.settings.paymentMethods.includes(S.bill.method)) S.bill.method = S.settings.paymentMethods[0];
      S.form.paymentMethodsText = S.settings.paymentMethods.join(', ');
      toast('Saved.'); render();
    },
    async testPrint() { await call('testPrint'); toast('Test receipt sent to the printer.'); },
    async testPreview() { S.modal = { type: 'preview', html: await call('testReceiptHtml') }; render(); },
    async pickImage(el) {
      const data = await call('chooseImage');
      if (!data) return;
      S.settings = await call('saveSettings', { [el.dataset.key]: data });
      toast('Saved.'); render();
    },
    async clearImage(el) { S.settings = await call('saveSettings', { [el.dataset.key]: '' }); render(); },
    async pickBackup() {
      const dir = await call('chooseBackupDir');
      if (!dir) return;
      S.settings = await call('saveSettings', { backupDir: dir });
      await call('backupNow');
      await refreshInfo();
      toast('Backup folder saved and a copy made.');
    },
    async clearBackup() { S.settings = await call('saveSettings', { backupDir: '' }); await refreshInfo(); },
    async backupNow() { await call('backupNow'); await refreshInfo(); toast('Backup done.'); },
    async addUser() {
      const u = S.newUser;
      await call('saveUser', { name: u.name, username: u.username, password: u.password, role: 'staff' });
      S.newUser = { name: '', username: '', password: '' };
      S.users = await call('listUsers');
      toast('Staff added.'); render();
    },
    userPw(el) {
      const u = S.users.find((x) => x.id === Number(el.dataset.id));
      S.modal = { type: 'userpw', name: u.name, user: u, value: '', error: '' };
      render();
    },
    async userToggle(el) {
      const u = S.users.find((x) => x.id === Number(el.dataset.id));
      await call('saveUser', { ...u, active: !u.active });
      S.users = await call('listUsers');
      render();
    },
    async changePw() {
      if (S.pw.a !== S.pw.b) throw new Error('The two new passwords are not the same.');
      await call('changePassword', S.pw.old, S.pw.a);
      S.pw = { old: '', a: '', b: '' };
      toast('Password changed.'); render();
    },
  };

  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    if (!el || el.disabled) return;
    const fn = ACT[el.dataset.act];
    if (fn) safe(() => fn(el, e));
  });

  document.addEventListener('click', (e) => { if (S.dd && !e.target.closest('.dd')) { S.dd = null; render(); } });

  document.addEventListener('input', (e) => {
    const el = e.target;
    if (el.dataset.qty) {
      const v = parseInt(el.value, 10);
      const line = S.bill.lines.find((l) => l.suitId === Number(el.dataset.qty));
      if (line && Number.isInteger(v) && v >= 1 && v <= M.MAX_QTY) {
        const cap = maxQty(line.suitId);
        if (v > cap) { line.qty = cap; toast(`Only ${cap} of ${line.name} in stock.`, 'error'); } else { line.qty = v; render(); }
      }
      return;
    }
    if (!el.dataset.bind) return;
    let v = el.type === 'checkbox' ? el.checked : el.value;
    if (el.dataset.kind === 'digits') { const c = String(v).replace(/\D/g, ''); if (c !== v) el.value = c; v = c; }
    if (el.dataset.kind === 'signed') { const c = String(v).replace(/[^\d-]/g, '').replace(/(?!^)-/g, ''); if (c !== v) el.value = c; v = c; }
    if (el.dataset.kind === 'decimal') { const c = String(v).replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1'); if (c !== v) el.value = c; v = c; }
    setPath(S, el.dataset.bind, v);
    if (el.dataset.rerender) render();
    if (el.dataset.bills) loadBillsSoon();
    if (el.dataset.retq) loadReturnsSoon();
    if (el.dataset.sales && S.reveal.on) safe(async () => { await loadSales(); render(); });
    if (el.dataset.clearday) S.profit.day = '';
    if (el.dataset.profit && S.reveal.on) safe(async () => { await loadProfit(); render(); });
  });

  document.addEventListener('change', (e) => {
    const el = e.target;
    if (el.dataset.qty) { const line = S.bill.lines.find((l) => l.suitId === Number(el.dataset.qty)); if (line) el.value = line.qty; return; }
    if (el.dataset.sizesel) { S.sizeSel[el.dataset.sizesel] = Number(el.value); render(); return; }
    if (el.tagName === 'SELECT' && el.dataset.bind) {
      let v = el.value;
      if (el.dataset.kind === 'number') v = Number(v);
      setPath(S, el.dataset.bind, v);
      if (el.dataset.bills) loadBillsSoon();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const el = e.target;
    const act = el && el.dataset && el.dataset.enter;
    if (act && ACT[act]) { e.preventDefault(); safe(() => ACT[act](el, e)); }
  });

  // Nothing that goes wrong on a screen should leave the person with a blank window.
  window.addEventListener('error', (e) => { try { toast('Something went wrong on this screen. Your saved bills are safe.', 'error'); } catch (x) { /* ignore */ } console.error(e.error || e.message); });
  window.addEventListener('unhandledrejection', (e) => { e.preventDefault(); try { toast(e.reason && e.reason.message ? e.reason.message : 'Something went wrong. Your saved bills are safe.', 'error'); } catch (x) { /* ignore */ } });

  boot().catch((e) => { document.getElementById('app').textContent = 'Could not start: ' + e.message; });
})();
