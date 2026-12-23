'use strict';

// Returns and exchanges. A return is its own record (RET-0001) linked to the bill; the bill itself is never edited,
// so the bill list can always show "this bill had a return". Money rules:
//  * The customer gets back what they really paid for those pieces (a discount on the bill is shared out fairly).
//  * If the bill still has udhaar, the refund first cancels that debt, only the rest is paid out.
//  * An exchange is a return plus a new bill; the returned value pays for the new goods.
const pad4 = (n) => String(n).padStart(4, '0');

function install(Service, h) {
  const { UserError, clone, dateKeyOf, isRupees, dueOf } = h;
  const P = Service.prototype;

  // value of the first k pieces of a line, as part of the line's paid share (integer maths)
  const cum = (share, qty, k) => Math.floor((2 * share * k + qty) / (2 * qty));

  P._shares = function (b) {
    const out = [];
    let used = 0;
    b.lines.forEach((l, i) => {
      const s = i === b.lines.length - 1 ? b.total - used : Math.floor((2 * l.amount * b.total + b.subtotal) / (2 * b.subtotal));
      out.push(s);
      used += s;
    });
    return out;
  };

  P._returnedQty = function (billId) {
    const q = {};
    for (const r of this.d.returns || []) {
      if (r.billId !== billId) continue;
      for (const l of r.lines) q[l.lineIndex] = (q[l.lineIndex] || 0) + l.qty;
    }
    return q;
  };

  P._addReturnInfo = function (c) {
    const recs = (this.d.returns || []).filter((r) => r.billId === c.id);
    c.returnState = 'none';
    if (recs.length) {
      const q = this._returnedQty(c.id);
      c.lines.forEach((l, i) => { l.returned = q[i] || 0; });
      c.returnState = c.lines.every((l) => l.returned >= l.qty) ? 'full' : 'partial';
      c.returns = recs.map((r) => ({ id: r.id, ref: r.ref, type: r.type, value: r.value, createdAt: r.createdAt, newInvoice: r.newInvoice || '', reason: r.reason }));
    }
    if (c.exchangeOf) {
      const o = this.d.bills.find((x) => x.id === c.exchangeOf);
      c.exchangeOfInvoice = o ? o.invoice : '';
    }
  };

  P._udhaarRoom = function (b) {
    if (dueOf(b) <= 0) return 0;
    const done = (this.d.returns || []).filter((r) => r.billId === b.id).reduce((n, r) => n + (r.toUdhaar || 0), 0);
    return Math.max(0, Math.min(dueOf(b) - done, this._balanceOf(b.customerKey)));
  };

  P._retView = function (r) {
    const c = clone(r);
    const u = this._user();
    if (!u || u.role !== 'owner') {
      delete c.costBack;
      for (const l of c.lines) delete l.costBack;
    }
    return c;
  };

  P.returnableBill = function (id) {
    this._requireUser();
    const b = this.d.bills.find((x) => x.id === id);
    if (!b) throw new UserError('Bill not found.');
    if (b.status !== 'paid') throw new UserError('A cancelled bill cannot be returned.');
    const shares = this._shares(b);
    const q = this._returnedQty(b.id);
    const lines = b.lines.map((l, i) => {
      const done = q[i] || 0;
      const left = l.qty - done;
      const refund = [];
      for (let k = 0; k <= left; k++) refund.push(cum(shares[i], l.qty, done + k) - cum(shares[i], l.qty, done));
      return { idx: i, suitId: l.suitId, name: l.name, price: l.price, qty: l.qty, returned: done, left, refund };
    });
    return { bill: this._view(b), lines, udhaarRoom: this._udhaarRoom(b), methods: this.d.settings.paymentMethods.slice() };
  };

  P._commitReturn = function (d, rec, b, user) {
    d.returns.push(rec);
    for (const l of rec.lines) {
      if (!l.restock) continue;
      const suit = d.suits.find((x) => x.id === l.suitId);
      if (suit && suit.stock !== null && suit.stock !== undefined) {
        suit.stock += l.qty;
        this._logStock(d, suit, l.qty, `Return ${rec.ref} of ${b.invoice}`, user);
      }
    }
    if (rec.toUdhaar > 0) {
      d.payments.push({
        id: ++d.counters.id, uid: 'ret-' + rec.uid, kind: 'return', customerKey: b.customerKey, customerName: b.customerName,
        amount: rec.toUdhaar, method: 'Return', note: `${rec.ref} of ${b.invoice}`, at: rec.createdAt, dateKey: rec.dateKey, by: user.name,
      });
    }
    this._audit(user, rec.type, `${rec.ref} of ${b.invoice}: value ${rec.value}, paid out ${rec.cashOut}, approved by ${rec.approvedBy}`);
  };

  P.createReturn = function (input = {}) {
    const user = this._requireUser();
    const uid = String(input.uid || '');
    if (uid.length < 8) throw new UserError('This return has no reference number. Please start again.');
    const dup = (this.d.returns || []).find((r) => r.uid === uid);
    if (dup) {
      const nb = dup.newBillId ? this.d.bills.find((x) => x.id === dup.newBillId) : null;
      return { record: this._retView(dup), bill: this._view(this.d.bills.find((x) => x.id === dup.billId)), newBill: nb ? this._view(nb) : null, duplicate: true };
    }
    const owner = this.d.users.find((x) => x.role === 'owner' && x.active);
    if (!owner) throw new UserError('There is no owner account.');
    if (!String(input.secret || '')) throw new UserError('The owner must approve with the owner password or PIN.');
    if (!this._secretOk(owner, String(input.secret))) throw new UserError('Wrong owner password or PIN.');

    const b = this.d.bills.find((x) => x.id === input.billId);
    if (!b) throw new UserError('Bill not found.');
    if (b.status !== 'paid') throw new UserError('A cancelled bill cannot be returned.');
    const reason = String(input.reason || '').trim().slice(0, 200);
    if (reason.length < 2) throw new UserError('Choose or write the reason.');
    if (!Array.isArray(input.items) || !input.items.length) throw new UserError('Choose what is being returned.');
    const restock = input.restock !== false;

    const shares = this._shares(b);
    const done = this._returnedQty(b.id);
    const merged = new Map();
    for (const it of input.items) {
      const i = Number(it.lineIndex);
      const qty = Number(it.qty);
      if (!Number.isInteger(i) || i < 0 || i >= b.lines.length) throw new UserError('An item is not on this bill.');
      if (!Number.isInteger(qty) || qty < 1) throw new UserError('Quantity must be a whole number, 1 or more.');
      merged.set(i, (merged.get(i) || 0) + qty);
    }
    const lines = [];
    let value = 0;
    let costBack = 0;
    let costKnown = true;
    for (const [i, qty] of merged) {
      const l = b.lines[i];
      const before = done[i] || 0;
      if (qty > l.qty - before) throw new UserError(`Only ${l.qty - before} of ${l.name} can still be returned.`);
      const amount = cum(shares[i], l.qty, before + qty) - cum(shares[i], l.qty, before);
      value += amount;
      let cb = null;
      if (l.cost === null || l.cost === undefined) costKnown = false; else cb = restock ? l.cost * qty : 0;
      if (cb !== null) costBack += cb;
      lines.push({ suitId: l.suitId, name: l.name, lineIndex: i, qty, amount, restock, costBack: cb });
    }
    if (value < 1) throw new UserError('Nothing to refund on these items.');

    const toUdhaar = Math.min(value, this._udhaarRoom(b));
    const creditAvail = value - toUdhaar;
    const exchange = input.exchange && Array.isArray(input.exchange.lines) && input.exchange.lines.length ? input.exchange : null;
    const refundMethod = String(input.refundMethod || '');

    const base = (now) => ({
      id: 0, uid, no: 0, ref: '', type: exchange ? 'exchange' : 'return',
      createdAt: now.toISOString(), dateKey: dateKeyOf(now), cashier: user.name, approvedBy: owner.name,
      billId: b.id, invoice: b.invoice, customerName: b.customerName, customerPhone: b.customerPhone, customerKey: b.customerKey,
      lines, value, costBack: costKnown ? costBack : null, credit: 0, toUdhaar, cashOut: 0, method: '', reason, restock,
      newBillId: null, newInvoice: '',
    });
    const number = (d, rec) => { rec.id = ++d.counters.id; rec.no = ++d.counters.retNo; rec.ref = 'RET-' + pad4(rec.no); };

    if (!exchange) {
      const cashOut = creditAvail;
      if (cashOut > 0 && !this.d.settings.paymentMethods.includes(refundMethod)) throw new UserError('Choose how the money is given back.');
      return this.store.run((d) => {
        const rec = base(this.now());
        number(d, rec);
        rec.cashOut = cashOut;
        rec.method = cashOut > 0 ? refundMethod : (toUdhaar > 0 ? 'Udhaar' : '');
        this._commitReturn(d, rec, b, user);
        return { record: this._retView(rec), bill: this._view(b), newBill: null, duplicate: false };
      });
    }

    // Exchange: make the new bill first (it checks stock and payment), the record is written in the same save.
    let newTotal = 0;
    for (const l of exchange.lines) {
      const suit = this.d.suits.find((x) => x.id === l.suitId);
      if (suit) newTotal += suit.price * (Number(l.qty) || 0);
    }
    if (creditAvail > newTotal && !this.d.settings.paymentMethods.includes(refundMethod)) throw new UserError('Choose how the extra money is given back.');
    let rec = null;
    const made = this._makeBill({
      uid: 'ex-' + uid,
      lines: exchange.lines,
      method: exchange.method,
      received: exchange.received,
      customerName: b.customerName,
      customerPhone: b.customerPhone,
    }, {
      credit: creditAvail,
      exchangeOf: b.id,
      inTx: (d, nb) => {
        rec = base(this.now());
        number(d, rec);
        rec.credit = nb.exchangeCredit;
        rec.cashOut = creditAvail - nb.exchangeCredit;
        rec.method = rec.cashOut > 0 ? refundMethod : (nb.method === 'Exchange' ? 'Exchange' : nb.method);
        rec.newBillId = nb.id;
        rec.newInvoice = nb.invoice;
        this._commitReturn(d, rec, b, user);
      },
    });
    return { record: this._retView(rec), bill: this._view(b), newBill: made.bill, duplicate: false };
  };

  P.getReturn = function (id) {
    this._requireUser();
    const r = (this.d.returns || []).find((x) => x.id === id);
    if (!r) throw new UserError('Return not found.');
    return this._retView(r);
  };

  // { text, from, to, limit } newest first, plus a small summary
  P.listReturns = function ({ text, from, to, limit } = {}) {
    const u = this._requireUser();
    const q = String(text || '').trim().toLowerCase();
    const max = Math.min(Number(limit) || 200, 500);
    const all = this.d.returns || [];
    const out = [];
    for (let i = all.length - 1; i >= 0 && out.length < max; i--) {
      const r = all[i];
      if (from && r.dateKey < from) continue;
      if (to && r.dateKey > to) continue;
      if (q && !(`${r.ref} ${r.invoice} ${r.newInvoice} ${r.customerName} ${r.customerPhone} ${r.reason} ${r.lines.map((l) => l.name).join(' ')}`.toLowerCase().includes(q))) continue;
      out.push(this._retView(r));
    }
    const today = dateKeyOf(this.now());
    const month = today.slice(0, 7);
    const sm = { total: all.length, today: all.filter((r) => r.dateKey === today).length, month: all.filter((r) => r.dateKey.startsWith(month)).length, exchanges: all.filter((r) => r.type === 'exchange').length };
    if (u.role === 'owner') {
      sm.monthValue = all.filter((r) => r.dateKey.startsWith(month)).reduce((n, r) => n + r.value, 0);
      sm.monthCashOut = all.filter((r) => r.dateKey.startsWith(month)).reduce((n, r) => n + r.cashOut, 0);
    }
    return { records: out, summary: sm };
  };

  // used by the reports: the return records in a date window (pred gets the dateKey)
  P._retsWhere = function (pred) {
    return (this.d.returns || []).filter((r) => pred(r.dateKey));
  };
  P._retTotals = function (recs) {
    const byMethod = {};
    let value = 0;
    let cashOut = 0;
    for (const r of recs) {
      value += r.value;
      cashOut += r.cashOut;
      if (r.cashOut > 0) byMethod[r.method] = (byMethod[r.method] || 0) + r.cashOut;
    }
    return { count: recs.length, value, cashOut, byMethod };
  };
  void isRupees;
}

module.exports = { install };
