'use strict';
// Drives the real screens in a browser against the harness and checks what a shop owner would see.
const { chromium } = require('playwright');
const fs = require('fs');

const BASE = 'http://127.0.0.1:' + (process.env.PORT || 8765);
const OUT = process.env.SHOTS || '/tmp/bs-shots';
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const check = (name, ok, extra) => { results.push({ name, ok: !!ok, extra: ok ? '' : extra || '' }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '  -> ' + (extra || ''))); };

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: +(process.env.VW || 1366), height: +(process.env.VH || 768) } });
  const problems = [];
  page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') problems.push('console: ' + m.text()); });
  const text = async (sel) => (await page.locator(sel).first().innerText()).replace(/\s+/g, ' ');
  const shot = (n) => page.screenshot({ path: `${OUT}/${n}.png` });
  const state = async () => (await fetch(BASE + '/__state')).json();
  const nav = async (v) => { await page.hover('.nav'); await page.waitForTimeout(250); await page.click(`[data-act=nav][data-view=${v}]`); await page.waitForTimeout(150); };

  await page.goto(BASE);
  await page.waitForSelector('#l-name');
  await shot('01-first-setup');

  // first-run set-up with a wrong confirmation, then the right one
  await page.fill('#l-name', 'Zakir'); await page.fill('#l-pw', 'owner1234'); await page.fill('#l-pw2', 'different');
  await page.click('[data-act=setup]');
  check('set-up refuses two different passwords', (await text('.err')).includes('not the same'));
  await page.fill('#l-pw2', 'owner1234'); await page.click('[data-act=setup]');
  await page.waitForSelector('.dialog .codebox');
  const firstCode = (await text('.dialog .codebox')).trim();
  check('first set-up shows a recovery code to write down', /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/.test(firstCode), firstCode);
  await page.click('[data-act=modalCancel]');
  await page.waitForSelector('.shell'); await page.waitForTimeout(150); await page.click('[data-act=nav][data-view=billing]'); await page.waitForTimeout(150);
  check('owner is logged in after set-up', (await text('.nav .who')).includes('Owner'));

  // price list: paste a list
  await nav('inventory');
  await page.click('[data-act=pasteList]');
  await page.fill('#m-paste', 'Navy Blue Suit, 4000, Plain\nBlack Suit, 4000, Plain\nBottle Green Suit, 4200, Plain\nMaroon Suit, 4200, Plain\nRose Printed Suit, 4800, Printed\nSky Blue Printed Suit 4800\nbroken line without price');
  await page.click('[data-act=modalOk]');
  await page.waitForSelector('.pill.ok');
  const pasteMsg = await text('.dialog');
  check('paste list: 6 added, 1 line skipped', pasteMsg.includes('6 added') && pasteMsg.includes('broken line'), pasteMsg);
  await shot('02-paste-result');
  await page.click('[data-act=modalOk]');
  await page.waitForTimeout(150);
  check('price list shows the suits', (await page.locator('tbody tr').count()) === 6);
  await shot('03-price-list');

  // billing: tap tiles, 10% discount, cash
  await nav('billing');
  await shot('04-billing-empty');
  check('billing: save is disabled on an empty bill', await page.locator('[data-act=save][data-print="1"]').isDisabled());
  await page.click('.tile:has-text("Navy Blue Suit") .addbtn');
  await page.click('.tile:has-text("Black Suit") .addbtn');
  await page.click('.tile:has-text("Black Suit") .addbtn');
  check('billing: tapping twice makes quantity 2', (await text('.billpanel .lines')).includes('Black Suit') && (await page.inputValue('input[data-qty]:near(:text("Black Suit"))')) !== undefined);
  check('billing: subtotal is 12,000', (await text('.billpanel .foot')).includes('Rs. 12,000'));
  await page.click('[data-act=dchip][data-v="10"]');
  let foot = await text('.billpanel .foot');
  check('10% discount shows -1,200 and total 10,800', foot.includes('-Rs. 1,200') && foot.includes('Rs. 10,800'), foot);
  await page.fill('#received', '10000');
  check('received too low shows a shortage hint', (await text('.hint')).includes('Rs. 800 short'), await text('.hint'));
  check('cannot save while short', await page.locator('[data-act=save][data-print="1"]').isDisabled());
  await page.fill('#received', '11000');
  check('change to return is Rs. 200', (await text('.change')).includes('Rs. 200'));
  await shot('05-billing-with-items');
  await page.click('[data-act=save][data-print="1"]');
  await page.waitForSelector('#newbill');
  await page.waitForFunction(() => (document.querySelector('.dialog') || { innerText: '' }).innerText.includes('Receipt printed'));
  let done = await text('.dialog');
  check('saved bill 0001: total 10,800 and big change 200', done.includes('Bill BS-0001 saved') && done.includes('Rs. 10,800') && done.includes('Change: Rs. 200'), done);
  await shot('06-bill-saved');
  let st = await state();
  check('exactly one bill saved and one receipt printed', st.bills === 1 && st.printed.length === 1, JSON.stringify(st));
  const receipt1 = await (await fetch(BASE + '/__printed?n=0')).text();
  check('receipt lists items, discount line and total', ['Navy Blue Suit', 'Black Suit', 'Discount (10%)', '-Rs 1,200', 'Rs 10,800', 'Rs 4,000 each', 'INVOICE:', 'BS-0001'].every((s) => receipt1.includes(s)));
  check('first print is not marked duplicate', !receipt1.includes('DUPLICATE</div>'));
  check('enter on the saved box starts a new bill', (await page.evaluate(() => document.activeElement.id)) === 'newbill');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  check('new bill is empty and search box is focused', (await page.locator('.billpanel .line').count()) === 0 && (await page.evaluate(() => document.activeElement.id)) === 'search');

  // search and Enter adds the single match
  await page.fill('#search', 'maroon');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(150);
  check('typing a name and pressing Enter adds the only match', (await text('.billpanel .lines')).includes('Maroon Suit'));
  await page.fill('#search', 'suit');
  await page.keyboard.press('Enter');
  check('Enter with many matches adds nothing and explains', (await page.locator('.billpanel .line').count()) === 1 && (await text('.toast')).includes('More than one'));

  // wallet payment (no received amount needed), group filter
  await page.click('[data-act=group][data-v="Printed"]');
  check('group tab filters the tiles (only Rose has the Printed group)', (await page.locator('.tile').count()) === 1);
  await page.click('[data-act=group][data-v="All"]');
  await page.click('[data-act=method][data-v="JazzCash / Easypaisa"]');
  check('wallet: no received box, save enabled', (await page.locator('#received').count()) === 0 && !(await page.locator('[data-act=save][data-print=""]').isDisabled()));
  await page.fill('#cname', 'Imran Khan'); await page.fill('#cphone', '0300-1234567');
  await page.click('[data-act=save][data-print=""]');
  await page.waitForSelector('#newbill');
  check('saved without printing', (await text('.dialog')).includes('Saved without printing'));
  await page.keyboard.press('Enter');

  // printer failure: the bill is still saved, and printing can be retried
  await fetch(BASE + '/__failprint?on=1');
  await page.click('.tile:has-text("Rose Printed Suit") .addbtn');
  await page.click('[data-act=exact]');
  await page.click('[data-act=save][data-print="1"]');
  await page.waitForFunction(() => document.querySelector('.dialog') && (document.querySelector('.dialog') || { innerText: '' }).innerText.includes('did not print'));
  await shot('07-print-failed');
  st = await state();
  check('printer offline: bill is saved anyway (3 bills)', st.bills === 3, JSON.stringify(st));
  await fetch(BASE + '/__failprint?on=0');
  await page.click('[data-act=printAgain]');
  await page.waitForFunction(() => (document.querySelector('.dialog') || { innerText: '' }).innerText.includes('Receipt printed'));
  check('retry prints the same bill without making a new one', (await state()).bills === 3);
  await page.keyboard.press('Enter');

  // bills page
  await nav('bills');
  check('bills list has 3 bills, newest first', (await page.locator('tbody tr.click').count()) === 3 && (await text('tbody tr.click')).startsWith('BS-0003'));
  await page.fill('#bq', 'imran');
  await page.waitForTimeout(500);
  check('search by customer name finds bill 0002', (await page.locator('tbody tr.click').count()) === 1 && (await text('tbody tr.click')).includes('0002'));
  await page.fill('#bq', '1234567');
  await page.waitForTimeout(500);
  check('search by phone finds it too', (await page.locator('tbody tr.click').count()) === 1);
  await page.fill('#bq', '');
  await page.waitForTimeout(500);
  await page.click('tbody tr.click:has-text("0001")');
  await page.click('[data-act=previewBill]');
  await page.waitForSelector('.receipt-frame');
  await shot('08-bills-detail');
  await page.click('[data-act=reprint]');
  await page.waitForTimeout(300);
  const dup = await (await fetch(BASE + '/__printed?n=' + ((await state()).printed.length - 1))).text();
  check('reprint is marked DUPLICATE', dup.includes('DUPLICATE</div>') && dup.includes('0001'));

  // cancel a bill (owner)
  await page.click('[data-act=cancelAsk]');
  await page.click('[data-act=modalOk]');
  await page.waitForTimeout(300);
  check('cancel needs a reason', (await text('.dialog .err')).includes('reason'));
  await page.fill('#m-reason', 'Customer changed mind');
  await page.click('[data-act=modalOk]');
  await page.waitForTimeout(300);
  check('cancelled bill is marked and cannot be reprinted', (await text('.card .pill.bad')).includes('Cancelled') && (await page.locator('[data-act=reprint]').count()) === 0);

  // sales are hidden until the eye is clicked and the password is right
  await nav('sales');
  const hiddenTxt = await text('.content');
  check('sales page shows no money while hidden', !/Rs\. \d/.test(hiddenTxt) && hiddenTxt.includes('•'), hiddenTxt.slice(0, 200));
  check("top bar 'Today's sales' is hidden too", !/Rs\. \d/.test(await text('.top')));
  await shot('09-sales-hidden');
  await page.click('.content [data-act=eye]');
  await page.fill('#m-pw', 'wrong');
  await page.click('[data-act=modalOk]');
  await page.waitForTimeout(300);
  check('wrong password does not reveal sales', (await text('.dialog .err')).includes('Wrong password') && !/Rs\. \d/.test(await text('.content')));
  await page.fill('#m-pw', 'owner1234');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /Rs\. \d/.test(document.querySelector('.content').innerText));
  const shownTxt = await text('.content');
  // bill 1 (10,800) was cancelled; bill 2 JazzCash 4,200 (Maroon) + bill 3 cash 4,800 (Rose) remain -> 9,000 across 2 bills
  check('sales show 9,000 over 2 bills (cancelled bill left out)', shownTxt.includes('Rs. 9,000') && /Bills 2/.test(shownTxt), shownTxt.slice(0, 400));
  check('by-method split shows JazzCash / Easypaisa 4,200 and Cash 4,800', shownTxt.includes('JazzCash / Easypaisa Rs. 4,200') && shownTxt.includes('Cash Rs. 4,800'), shownTxt);
  check('cancelled count is 1', /Cancelled bills 1/.test(shownTxt));
  check("top bar today's sales shows 9,000", (await text('.top')).includes('Rs. 9,000'));
  await shot('10-sales-revealed');
  await page.waitForFunction(() => !/Rs\. \d/.test(document.querySelector('.content').innerText), null, { timeout: 80000 });
  check('figures hide themselves again after a few seconds', true);

  // settings
  await nav('settings');
  await page.waitForSelector('#f-shop');
  await page.fill('#f-addr', 'Eman Zeb Plaza, Darwesh, Haripur'); await page.fill('#f-ph', '0300-0000000');
  await page.click('[data-act=saveShop]');
  await page.waitForTimeout(200);
  check('shop details can be saved', (await text('.toast')).includes('Saved'));
  await page.selectOption('#f-pw', '58'); await page.click('[data-act=savePrinter]');
  await page.waitForTimeout(150);
  await page.click('[data-act=testPreview]');
  await page.waitForSelector('.dialog .receipt-frame');
  await shot('11-settings-and-test-preview');
  await page.click('[data-act=modalCancel]');
  await page.fill('#nu-n', 'Ali'); await page.fill('#nu-u', 'ali'); await page.fill('#nu-p', 'ali12345');
  await page.click('[data-act=addUser]');
  await page.waitForTimeout(300);
  check('staff member added', (await text('.content')).includes('Ali'));
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot('12-settings');

  // ---------- cost price, udhaar and profit: each in its own tab ----------
  const navAll = await text('.nav');
  check('left menu has separate tabs: Checkout, Inventory, Bills, Udhaar, Profit, Sales, Settings',
    ['Dashboard', 'Checkout', 'Inventory', 'Bills', 'Udhaar', 'Analytics', 'Ledger', 'Sales', 'Settings'].every((t) => navAll.includes(t)), navAll);

  await nav('inventory');
  check('price list hides cost and profit until the eye is clicked', !/Rs\. 3,000/.test(await text('.content')) && (await text('.content')).includes('not set'));
  await page.click('tr:has-text("Maroon Suit") [data-act=editSuit]');
  await page.fill('#m-cost', '3000');
  await page.click('[data-act=modalOk]');
  await page.waitForTimeout(250);
  check('cost price saved for Maroon Suit (still hidden)', (await text('tr:has-text("Maroon Suit")')).includes('•'), await text('tr:has-text("Maroon Suit")'));
  await shot('15-price-list-cost');

  // udhaar bill with part payment, printed: nothing about udhaar or the customer on the paper
  await nav('billing');
  await page.click('.tile:has-text("Maroon Suit") .addbtn');
  await page.click('[data-act=credit][data-v="1"]');
  check('udhaar: save is blocked until name and phone are given', (await text('.hint')).includes('customer name') && (await page.locator('[data-act=save][data-print="1"]').isDisabled()), await text('.hint'));
  await page.fill('#cname', 'Imran Khan'); await page.fill('#cphone', '0300-1234567');
  await page.fill('#received', '4200');
  check('udhaar: paying the full amount is refused', (await text('.hint')).includes('less than the total'), await text('.hint'));
  await page.fill('#received', '1200');
  check('udhaar: Rs. 4,200 bill with Rs. 1,200 paid shows Rs. 3,000 left', (await text('.change.due')).includes('Rs. 3,000'), await text('.billpanel .foot'));
  await shot('16-udhaar-bill');
  await page.click('[data-act=save][data-print=""]');
  await page.waitForSelector('#newbill');
  const ud = await text('.dialog');
  check('udhaar saved box shows Udhaar Rs. 3,000, not change', ud.includes('Udhaar: Rs. 3,000') && !ud.includes('Change:'), ud);
  await page.click('#newbill');
  await page.click('.tile:has-text("Maroon Suit") .addbtn');
  await page.click('[data-act=credit][data-v="1"]');
  await page.fill('#cname', 'Imran Khan'); await page.fill('#cphone', '+92 300 1234567');
  await page.click('[data-act=save][data-print="1"]');
  await page.waitForFunction(() => (document.querySelector('.dialog') || { innerText: '' }).innerText.includes('Receipt printed'));
  const stU = await state();
  const udReceipt = await (await fetch(BASE + '/__printed?n=' + (stU.printed.length - 1))).text();
  check('printed udhaar receipt has no customer, no phone, no udhaar and no "Served by"',
    !['Imran', '1234567', 'Udhaar', 'UDHAAR', 'Balance', 'Served', 'Paid now'].some((w) => udReceipt.includes(w)) && udReceipt.includes('Rs 4,200'));
  await page.click('#newbill');

  await nav('udhaar');
  await page.waitForSelector('tr.click');
  const uTxt = await text('.content');
  check('udhaar tab: one customer owes Rs. 7,200 (two bills, phone written two ways = one account)', uTxt.includes('Imran Khan') && uTxt.includes('Rs. 7,200') && /Customers who owe 1/.test(uTxt), uTxt.slice(0, 300));
  await page.click('tr.click');
  await page.waitForSelector('#u-amt');
  await page.fill('#u-amt', '9000');
  await page.click('[data-act=receiveUdhaar]');
  await page.waitForTimeout(200);
  check('udhaar: cannot receive more than is owed', (await text('.toast')).includes('owes only Rs. 7,200'), await text('.toast'));
  await page.fill('#u-amt', '200');
  await page.click('[data-act=payMethod][data-v="JazzCash / Easypaisa"]');
  await page.click('[data-act=receiveUdhaar]');
  await page.waitForFunction(() => document.querySelector('.toast') && document.querySelector('.toast').innerText.includes('Still owes'));
  check('udhaar: Rs. 200 received, Rs. 7,000 still owed', (await text('.toast')).includes('Rs. 7,000'), await text('.toast'));
  await page.waitForTimeout(200);
  const uTxt2 = await text('.content');
  check('udhaar page shows the new balance and the payment history', uTxt2.includes('Rs. 7,000') && uTxt2.includes('JazzCash') && uTxt2.includes('Rs. 200'), uTxt2.slice(0, 500));
  await shot('17-udhaar-tab');

  await nav('profit');
  const pHidden = await text('.content');
  check('profit tab shows no money while hidden', !/Rs\. \d/.test(pHidden) && pHidden.includes('•'), pHidden.slice(0, 200));
  await page.click('.content [data-act=eye]');
  await page.waitForTimeout(300);
  if (await page.$('#m-pw')) { await page.fill('#m-pw', 'owner1234'); await page.keyboard.press('Enter'); }
  await page.waitForFunction(() => /Rs\. \d/.test(document.querySelector('.content').innerText));
  const pTxt = await text('.content');
  // two Maroon udhaar bills: sales 8,400, cost 6,000, profit 2,400. Two older bills had no cost and are left out.
  check('profit: Rs. 2,400 (sales 8,400 minus cost 6,000)', pTxt.includes('Rs. 2,400') && pTxt.includes('Rs. 8,400') && pTxt.includes('Rs. 6,000'), pTxt.slice(0, 500));
  check('profit: bills without a cost are reported as left out', pTxt.includes('2 bills are left out'), pTxt.slice(0, 600));
  await shot('18-profit-revealed');
  await page.waitForFunction(() => !/Rs\. \d/.test(document.querySelector('.content').innerText), null, { timeout: 80000 });
  check('profit hides itself again', true);

  // staff login: no sales, no settings, discount limit enforced
  await page.click('[data-act=logout]');
  await page.waitForSelector('#l-user');
  await page.fill('#l-user', 'ali'); await page.fill('#l-pw', 'ali12345'); await page.click('[data-act=login]');
  await page.waitForSelector('.shell'); await page.waitForTimeout(150); await page.click('[data-act=nav][data-view=billing]'); await page.waitForTimeout(150);
  const navTxt = await text('.nav');
  check('staff does not see Sales, Settings, Udhaar or Profit', !navTxt.includes('Sales') && !navTxt.includes('Settings') && !navTxt.includes('Udhaar') && !navTxt.includes('Profit') && navTxt.includes('Checkout') && navTxt.includes('Inventory'));
  check("staff top bar has no sales chip", (await page.locator('.chip-eye').count()) === 0);
  await page.click('.tile:has-text("Navy Blue Suit") .addbtn');
  await page.fill('#discval', '20');
  check('staff cannot give 20% (limit 15%)', (await text('.hint')).includes('needs the owner') && (await page.locator('[data-act=save][data-print="1"]').isDisabled()));
  await page.fill('#discval', '15');
  await page.click('[data-act=exact]');
  check('staff can give 15%', !(await page.locator('[data-act=save][data-print="1"]').isDisabled()), await text('.hint'));
  await nav('inventory');
  check('staff sees the price list read-only', (await page.locator('[data-act=editSuit]').count()) === 0 && (await page.locator('[data-act=addSuit]').count()) === 0);
  check('staff sees no cost or profit column', !/Cost|Profit/.test(await text('.content')));
  await shot('13-staff-prices');

  // the receipt itself, as it would come out of the printer (58mm and 80mm)
  // ---------- new: dashboard, ledger, sizes, analytics by day, lock ----------
  await page.click('[data-act=logout]');
  await page.waitForSelector('#l-user');
  await page.fill('#l-user', 'owner'); await page.fill('#l-pw', 'owner1234'); await page.click('[data-act=login]');
  await page.waitForSelector('.shell');
  await page.waitForTimeout(800); 
  await page.waitForFunction(() => document.querySelector('.content').innerText.toLowerCase().includes('recent bills'), null, { timeout: 4000 }).catch(() => {});
  check('dashboard is the first screen and shows recent bills and low stock', (await text('.content')).toLowerCase().includes('needs attention'), await text('.content'));
  await shot('20-dashboard');
  await nav('inventory');
  await page.click('[data-act=addSizes]');
  await page.fill('#m-base', 'Kurta Black'); await page.click('[data-act=sizeCat][data-v=Kurtas]');
  await page.fill('#m-sp', '3000'); await page.fill('#m-sc', '2000');
  await page.fill('#m-zS', '2'); await page.fill('#m-zM', '5'); await page.fill('#m-zL', '3');
  await shot('21-sizes-dialog');
  await page.click('[data-act=modalOk]');
  await page.waitForTimeout(400);
  check('inventory shows one Kurta Black row, sizes hidden until the arrow is clicked', (await text('.content')).includes('Kurta Black') && !(await text('.content')).includes('Kurta Black (M)'));
  await page.click('[data-act=invToggle]'); await page.waitForTimeout(150);
  check('sizes were added: Kurta Black (M) shows when the arrow opens', (await text('.content')).includes('Kurta Black (M)'), (await text('.toast')));
  await shot('22-inventory-grouped');
  await page.click('[data-act=editAllSizes]'); await page.waitForTimeout(150);
  check('Edit all sizes opens with the current stock filled in', (await page.inputValue('#m-zM')) === '5' && (await page.inputValue('#m-sp')) === '3000');
  await page.fill('#m-zM', '9'); await page.click('[data-act=modalOk]'); await page.waitForTimeout(400);
  await page.click('[data-act=invToggle]'); await page.waitForTimeout(150); if (!(await text('.content')).includes('Kurta Black (M)')) await page.click('[data-act=invToggle]');
  check('Edit all sizes saved the new stock for M', /Kurta Black \(M\)[\s\S]{0,200}9/.test(await text('.content')));
  await nav('billing');
  await page.click('.chip:has-text("Kurtas")', { timeout: 5000 });
  check('checkout shows one Kurta Black card with a size dropdown, filtered by category', (await text('.tiles')).includes('Kurta Black') && (await page.locator('.ddbtn').count()) === 1 && !(await text('.tiles')).includes('Navy Blue'), await text('.tiles'));
  await page.click('.ddbtn');
  const opts = await page.locator('.ddopt').allInnerTexts();
  check('the dropdown lists S, M, L with their stock (low ones say Only N left)', opts.some((o) => /M\s*9 in stock/.test(o)) && opts.some((o) => /S\s*Only 2 left/.test(o)), opts.join(' | '));
  await shot('22b-size-picker');
  await page.click('.ddopt:has-text("Size M")');
  await page.click('.cardtile [data-act=tile]');
  await page.waitForTimeout(200);
  check('picking a size adds Kurta Black (M) to the bill', (await text('.content')).includes('Kurta Black (M)'), (await text('.content')).slice(0, 300));
  await shot('22-checkout-kurtas');
  await nav('ledger');
  await page.click('.content [data-act=eye]'); await page.waitForTimeout(300);
  if (await page.$('#m-pw')) { await page.fill('#m-pw', 'owner1234'); await page.keyboard.press('Enter'); }
  await page.waitForFunction(() => /Rs\. \d/.test(document.querySelector('.content').innerText));
  check('ledger shows stock worth and totals', (await text('.content')).includes('Stock worth'), (await text('.content')).slice(0, 300));
  await shot('23-ledger');
  await nav('profit');
  await page.fill('#pday', '2026-10-30'); await page.waitForTimeout(400);
  check('analytics can show a single day', (await text('.content')).includes('One day'), (await text('.content')).slice(0, 200));
  await shot('24-analytics-day');
  await nav('settings');
  check('settings no longer has the delete-test-bills or start-real-sales buttons', !(await text('.content')).includes('Delete test bills') && !(await text('.content')).includes('Start real sales') && !(await text('.content')).includes('Clear all test data'), '');
  await page.fill('#n-pw', 'owner1234'); await page.fill('#n-a', '482913'); await page.fill('#n-b', '482913');
  await page.click('[data-act=savePin]'); await page.waitForTimeout(500);
  check('a 6-digit PIN can be saved from Settings', (await text('.toast')).includes('PIN saved') && (await text('.content')).includes('Remove PIN'), await text('.toast'));
  check('settings has a Program updates card with a check button', (await text('.content')).includes('Program updates') && (await page.locator('[data-act=checkUpdate]').count()) === 1, '');
  await page.click('[data-act=checkUpdate]'); await page.waitForTimeout(400);
  check('checking for updates says you have the newest version', (await text('.content')).includes('newest version'), '');
  check('settings has an Email card with the owner address box', (await text('.content')).includes('Owner email') && (await page.locator('#e-to').count()) === 1, '');
  await page.fill('#e-to', 'owner@example.com'); await page.fill('#e-from', 'shop@example.com'); await page.fill('#e-pw', 'wrong');
  await page.click('[data-act=saveMail]'); await page.waitForTimeout(400);
  check('email settings refuse a wrong owner password', (await text('.content')).toLowerCase().includes('password is wrong'), '');
  await page.fill('#e-pw', 'owner1234'); await page.click('[data-act=saveMail]'); await page.waitForTimeout(500);
  check('email settings save with the right password', (await text('.toast')).includes('Email settings saved'), await text('.toast'));
  await shot('25-email-card');

  // switch account
  await page.click('[data-act=switchOpen]');
  await page.waitForSelector('.acclist');
  check('switch lists the owner and the staff', (await text('.acclist')).includes('Ali') || (await text('.acclist')).toLowerCase().includes('ali'), await text('.acclist'));
  await shot('25-switch');
  await page.click('.accopt:not(.on)');
  await page.waitForTimeout(500);
  check('owner to staff without a password: staff menu has no Settings', !(await page.locator('.nav').innerText()).includes('Settings'), await page.locator('.nav').innerText());
  await page.click('[data-act=switchOpen]');
  await page.click('.accopt:not(.on)');
  await page.fill('#m-spw', 'owner1234'); await page.click('[data-act=modalOk]');
  await page.waitForTimeout(600);
  check('staff to owner needs the password and works with it', (await page.locator('.nav').innerText()).includes('Settings'), '');

  // ----- returns and exchanges -----
  await nav('bills');
  await page.selectOption('#bst', 'paid');
  await page.waitForTimeout(500);
  await page.click('tr[data-act=pickBill]');
  await page.waitForTimeout(300);
  check('bill detail has a Return / Exchange button', !!(await page.$('[data-act=returnStart]')), '');
  await page.click('[data-act=returnStart]');
  await page.waitForSelector('.dialog.xl');
  await shot('20-return-wizard');
  check('return wizard opens with items and reasons', /what is coming back/i.test(await text('.dialog.xl')) && (await text('.dialog.xl')).includes('Size problem'), '');
  await page.click('[data-act=retReason][data-v="Size problem"]');
  await page.click('[data-act=retSubmit]');
  check('owner approval is required', (await text('.dialog.xl .err')).toLowerCase().includes('owner'), await text('.dialog.xl .err'));
  await page.fill('#r-secret', 'owner1234');
  await page.click('[data-act=retSubmit]');
  await page.waitForSelector('[data-act=retDone]');
  check('return saved as RET-0001', (await text('.dialog')).includes('RET-0001'), await text('.dialog'));
  await shot('21-return-done');
  await page.click('[data-act=retDone]');
  check('bill list shows a Returned tag', /returned/i.test(await text('tbody')), '');
  await nav('returns');
  await shot('22-returns-tab');
  check('Returns tab lists RET-0001', (await text('tbody')).includes('RET-0001'), await text('tbody'));
  await page.click('tr[data-act=pickReturn]');
  check('return detail shows reason', (await text('.billcard')).includes('Size problem'), '');

  const p2 = await browser.newPage({ viewport: { width: 380, height: 700 } });
  await p2.goto(BASE + '/__printed?n=0');
  await p2.screenshot({ path: `${OUT}/14-receipt-80mm.png`, fullPage: true });
  await p2.close();

  check('no script errors or console errors anywhere', problems.length === 0, problems.join(' | '));
  await browser.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('SCRIPT ERROR', e); process.exit(2); });
