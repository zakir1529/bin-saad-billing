'use strict';

// A small file-based data store. No database engine and no native modules, so it installs anywhere.
// Safety: every save writes a temporary file, flushes it to disk, keeps the previous version as data.json.bak,
// then swaps the new file in. If a save fails, memory is reloaded from disk so screen and disk never disagree.
const fs = require('fs');
const path = require('path');

const DEFAULT_SETTINGS = {
  shopName: 'Bin Saad Fabrics',
  address: '',
  phone: '',
  whatsapp: '',
  footer: 'Thank you for shopping with us',
  paperWidthMm: 80,
  printerName: '', // empty = the Windows default printer
  silentPrint: true,
  paymentMethods: ['Cash', 'JazzCash / Easypaisa', 'Bank'],
  discountLimitPct: 15, // staff cannot give more than this; the owner can
  revealNeedsPassword: true,
  backupDir: '',
  logo: '', // data URI, optional
  qr: '', // data URI, optional
  invoicePrefix: 'BS', // invoice numbers look like BS-0042
  exchangeNote: '', // no day limit on exchanges any more; this line stays empty
  lowStockAt: 7, // a suit with this many or fewer left is marked Low
  email: { to: '', from: '', host: 'smtp.gmail.com', port: 465, resetCode: true, dailyPdf: true, backupCopy: false, lowStock: true, sendAt: '22:30' },
  liveLocked: false, // true once real selling starts: test-data clearing is then switched off for good
  receiptOffsetMm: 0, // moves the receipt left (minus) or right (plus) if the printer is off-centre
};

function freshData() {
  return {
    version: 1,
    settings: { ...DEFAULT_SETTINGS },
    users: [],
    suits: [],
    bills: [],
    returns: [], // returns and exchanges (RET-0001 ...), each linked to its bill
    payments: [], // money received later from customers who took udhaar
    stockLog: [], // every change in how many of a suit are in the shop
    recovery: null, // the forgot-password code (stored only as a hash)
    emailSecret: '', // the sender's app password, already locked by Windows before it gets here
    emailReset: null, // the 6-digit code sent by email (stored only as a hash)
    emailState: { lastDaily: '', lastBackup: '' },
    counters: { billNo: 0, id: 0, retNo: 0 },
    audit: [],
  };
}

class Store {
  constructor(file) {
    this.file = file;
    this.data = null;
    this.lastSavedAt = null;
    this.reload();
  }

  _read(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }

  reload() {
    let loaded = null;
    if (fs.existsSync(this.file)) {
      try {
        loaded = this._read(this.file);
      } catch (e) {
        const bak = this.file + '.bak';
        if (fs.existsSync(bak)) {
          loaded = this._read(bak); // main file damaged: fall back to the previous good copy
        } else {
          throw new Error('The data file is damaged and no backup copy was found: ' + this.file);
        }
      }
    }
    const base = freshData();
    if (loaded) {
      this.data = {
        ...base,
        ...loaded,
        settings: { ...base.settings, ...(loaded.settings || {}), email: { ...base.settings.email, ...((loaded.settings || {}).email || {}) } },
        counters: { ...base.counters, ...(loaded.counters || {}) },
      };
    } else {
      this.data = base;
    }
    this._renameJazz();
    if (!this.data.migrations || !this.data.migrations.noExchangeNote) {
      this.data.settings.exchangeNote = '';
      this.data.migrations = { ...(this.data.migrations || {}), noExchangeNote: true };
    }
    if (this.data.settings.lowStockAt === 3) this.data.settings.lowStockAt = 7; // the old default; 7 or fewer now shows as Low
  }

  // JazzCash and Easypaisa are one payment method now. Done once; old bills keep every rupee, only the label changes.
  _renameJazz() {
    const d = this.data;
    if (d.migrations && d.migrations.jazzEasy && d.migrations.dressCoat) return;
    d.migrations = { ...(d.migrations || {}), dressCoat: true };
    const NEW = 'JazzCash / Easypaisa';
    const fix = (m) => (/^(jazzcash|easypaisa|easy ?paisa)$/i.test(String(m || '').trim()) ? NEW : m);
    const methods = [...new Set((d.settings.paymentMethods || []).map(fix))];
    d.settings.paymentMethods = methods.length ? methods : ['Cash', NEW, 'Bank'];
    for (const b of d.bills || []) { b.method = fix(b.method); }
    for (const p of d.payments || []) { p.method = fix(p.method); }
    d.migrations = { ...(d.migrations || {}), jazzEasy: true };
    for (const x of d.suits || []) { if (x.group === 'Dress Codes') x.group = 'Dress Coats'; if (typeof x.name === 'string') x.name = x.name.replace(/^Dress Code\b/, 'Dress Coat'); if (typeof x.base === 'string') x.base = x.base.replace(/^Dress Code\b/, 'Dress Coat'); }
  }

  save() {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = this.file + '.tmp';
    const json = JSON.stringify(this.data);
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, json);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (fs.existsSync(this.file)) fs.copyFileSync(this.file, this.file + '.bak');
    fs.renameSync(tmp, this.file);
    this.lastSavedAt = new Date();
  }

  // Run a change and save it. User mistakes (validated before any change) leave memory alone;
  // any other failure reloads from disk so a half-finished change is never kept.
  run(fn) {
    try {
      const result = fn(this.data);
      this.save();
      return result;
    } catch (e) {
      if (!(e && e.userError)) this.reload();
      throw e;
    }
  }

  // Copy the data file into a folder (for example a USB drive), one file per day, newest 60 days kept.
  backupTo(dir, now = new Date()) {
    if (!dir) throw new Error('No backup folder is set.');
    if (!fs.existsSync(this.file)) this.save();
    fs.mkdirSync(dir, { recursive: true });
    const p = (n) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
    const target = path.join(dir, `binsaad-${stamp}.json`);
    fs.copyFileSync(this.file, target);
    const old = fs.readdirSync(dir).filter((f) => /^binsaad-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    while (old.length > 60) fs.unlinkSync(path.join(dir, old.shift()));
    return target;
  }
}

module.exports = { Store, DEFAULT_SETTINGS, freshData };
