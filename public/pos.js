/* SWIFT-POS terminal (browser). Prices with the same core.js as the server,
   using cached catalog + promotion rules, so it keeps selling offline. */
(function () {
  'use strict';
  var Core = window.SwiftCore;

  // ---------- local storage (safe) ----------
  function load(k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* ignore */ } }

  var S = {
    info: load('swift.info', null),
    catalog: load('swift.catalog', null),
    outlet: load('swift.outlet', 'MVM'),
    tab: 'checkout',
    cart: [], scans: [], member: '', memberInfo: null, saleStart: null, payment: 'Cash',
    simOffline: false,       // the "Simulate offline" switch
    reachable: true,         // can we reach the server right now?
    queue: load('swift.queue', []),
    ret: { step: 1, sale: null, sku: null, qty: 1, reason: '', exchangeSku: '', result: null },
    lastVersion: null
  };

  var $ = function (s) { return document.querySelector(s); };
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function rm(n) { return 'RM ' + Number(n).toFixed(2); }
  function online() { return !S.simOffline && S.reachable; }
  function product(sku) { return (S.catalog ? S.catalog.products : []).find(function (p) { return p.sku === sku; }); }
  function outletName(id) { var o = (S.catalog ? S.catalog.outlets : []).find(function (x) { return x.id === id; }); return o ? o.name : id; }

  function toast(msg, err) {
    var t = $('#toast');
    t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false;
    clearTimeout(toast.t); toast.t = setTimeout(function () { t.hidden = true; }, 3500);
  }

  // ---------- API ----------
  function OfflineError() { this.message = 'Terminal is offline'; this.offline = true; }
  function api(method, url, body) {
    if (S.simOffline) return Promise.reject(new OfflineError());
    // X-Terminal identifies this till in the server's audit log.
    return fetch(url, { method: method, headers: { 'Content-Type': 'application/json', 'X-Terminal': 'POS-' + S.outlet }, body: body ? JSON.stringify(body) : undefined })
      .catch(function () { setReachable(false); throw new OfflineError(); })
      .then(function (r) {
        setReachable(true);
        return r.json().catch(function () { return {}; }).then(function (j) {
          if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
          return j;
        });
      });
  }
  function setReachable(v) {
    if (S.reachable !== v) { S.reachable = v; renderHeader(); if (S.tab === 'checkout') renderView(); }
  }

  // ---------- header ----------
  function renderHeader() {
    var i = S.info || { label: 'UNKNOWN', color: '#556', version: '?' };
    var env = $('#envBadge'); env.textContent = i.label; env.style.background = i.color;
    $('#versionBadge').textContent = 'v' + i.version;
    $('#versionBadge').title = i.commit ? 'Build ' + i.commit : '';
    var pill = $('#connPill');
    if (S.simOffline) { pill.textContent = 'Offline (simulated)'; pill.className = 'pill off'; }
    else if (!S.reachable) { pill.textContent = 'Server unreachable'; pill.className = 'pill lost'; }
    else { pill.textContent = 'Online'; pill.className = 'pill'; }
    $('#offlineBtn').textContent = S.simOffline ? 'Go back online' : 'Simulate offline';
    var sync = $('#syncBtn');
    sync.hidden = !S.queue.length;
    sync.textContent = 'Sync now (' + S.queue.length + ')';
    sync.disabled = !online();
    var sel = $('#outletSelect');
    if (S.catalog && sel.options.length !== S.catalog.outlets.length) {
      sel.innerHTML = S.catalog.outlets.map(function (o) { return '<option value="' + esc(o.id) + '">' + esc(o.name) + '</option>'; }).join('');
    }
    sel.value = S.outlet;
    $('#foot').textContent = i.releaseNotes ? 'Release v' + i.version + ': ' + i.releaseNotes : '';
  }

  function refreshInfo() {
    if (S.simOffline) return Promise.resolve();
    return api('GET', '/api/info').then(function (i) {
      if (S.lastVersion && S.lastVersion !== i.version) toast('This terminal is now running v' + i.version);
      S.lastVersion = i.version;
      S.info = i; save('swift.info', i); renderHeader();
    }).catch(function () { renderHeader(); });
  }

  function refreshCatalog() {
    return api('GET', '/api/catalog').then(function (c) {
      S.catalog = c; save('swift.catalog', c); renderHeader();
    });
  }

  // ---------- offline queue + sync ----------
  function syncQueue(silent) {
    if (!S.queue.length || !online()) return Promise.resolve();
    var batch = S.queue.slice();
    return api('POST', '/api/sales', { sales: batch }).then(function (r) {
      var done = r.accepted.concat(r.duplicates);
      S.queue = S.queue.filter(function (s) { return done.indexOf(s.id) < 0; });
      save('swift.queue', S.queue);
      renderHeader();
      if (r.rejected.length) toast('Some sales were rejected: ' + r.rejected.map(function (x) { return x.id + ' (' + x.error + ')'; }).join(', '), true);
      else if (done.length && !silent) toast(done.length + ' offline sale(s) synced to the cloud');
      else if (done.length) toast(done.length + ' offline sale(s) synced automatically');
      if (S.tab !== 'checkout') renderView();
    }).catch(function () { /* still offline */ });
  }

  // ---------- CHECKOUT ----------
  // A phone number counts as a member unless the cloud says it is not one
  // (offline, the terminal cannot check, so it trusts the cashier).
  function memberActive() {
    return !!S.member.trim() && !(S.memberInfo && S.memberInfo.found === false);
  }
  function priced() {
    if (!S.cart.length) return { lines: [], subtotal: 0, discount: 0, total: 0 };
    return Core.priceCart(S.cart, S.catalog.products, S.catalog.promotions, { member: memberActive() });
  }
  function lookupMember() {
    S.memberInfo = null;
    if (!S.member.trim()) { renderView(); return; }
    if (!online()) { S.memberInfo = { offline: true }; renderView(); return; }
    api('GET', '/api/members/lookup?phone=' + encodeURIComponent(S.member.trim()))
      .then(function (r) { S.memberInfo = r; renderView(); })
      .catch(function () { S.memberInfo = { offline: true }; renderView(); });
  }
  function memberLine() {
    var i = S.memberInfo;
    if (!S.member.trim() || !i) return '';
    if (i.offline) return '<div class="small muted">Offline: member will be verified when the sale syncs.</div>';
    if (!i.found) return '<div class="small" style="color:#B91C1C">Not a member yet. Member prices do not apply.</div>';
    return '<div class="small" style="color:#15803D"><b>' + esc(i.name) + '</b> · ' + esc(i.tier) + ' member · ' + Number(i.points).toLocaleString() + ' points</div>';
  }
  function addSku(code) {
    code = String(code || '').trim().toUpperCase();
    // Accept either the item code (SKU) or its EAN-13 barcode.
    var byBarcode = (S.catalog ? S.catalog.products : []).find(function (p) { return p.barcode && p.barcode === code; });
    var sku = byBarcode ? byBarcode.sku : code;
    if (!product(sku)) { toast('Unknown barcode: ' + code, true); return; }
    if (!S.cart.length) S.saleStart = Date.now();   // time per sale starts at the first scan (KPI)
    var line = S.cart.find(function (l) { return l.sku === sku; });
    if (line) line.qty++; else S.cart.push({ sku: sku, qty: 1 });
    S.scans.push(sku);
    S.flash = sku;
    renderView();
  }
  function undoScan() {
    var sku = S.scans.pop();
    if (!sku) return;
    var line = S.cart.find(function (l) { return l.sku === sku; });
    if (line) { line.qty--; if (!line.qty) S.cart = S.cart.filter(function (l) { return l !== line; }); }
    toast('Removed last scan: ' + sku);
    renderView();
  }
  function setQty(sku, d) {
    var line = S.cart.find(function (l) { return l.sku === sku; });
    if (!line) return;
    line.qty += d;
    if (line.qty <= 0) S.cart = S.cart.filter(function (l) { return l !== line; });
    renderView();
  }
  function receiptNo() {
    return S.outlet + '-' + Date.now().toString(36).slice(-5).toUpperCase() + Math.random().toString(36).slice(2, 4).toUpperCase();
  }
  function pay() {
    var p = priced();
    if (!p.lines.length) return;
    var sale = {
      id: receiptNo(), outlet: S.outlet, member: memberActive() ? S.member.trim() : null, payment: S.payment,
      lines: p.lines, subtotal: p.subtotal, discount: p.discount, total: p.total,
      createdAt: new Date().toISOString(), offline: false,
      durationMs: S.saleStart ? Date.now() - S.saleStart : null
    };
    var queueIt = function () {
      sale.offline = true;
      S.queue.push(sale); save('swift.queue', S.queue);
      showReceipt(sale, true);
    };
    var finish = function () { S.cart = []; S.scans = []; S.member = ''; S.memberInfo = null; S.saleStart = null; renderHeader(); renderView(); };
    if (!online()) { queueIt(); finish(); return; }
    api('POST', '/api/sales', { sales: [sale] }).then(function (r) {
      if (r.rejected.length) { toast(r.rejected[0].error, true); return; }
      showReceipt(sale, false); finish();
    }).catch(function (e) {
      if (e.offline) { queueIt(); finish(); } else toast(e.message, true);
    });
  }
  function showReceipt(sale, offline) {
    var m = $('#modal');
    m.innerHTML = '<div class="card receipt">' +
      '<h2>Receipt ' + esc(sale.id) + '</h2>' +
      '<div class="muted">' + esc(outletName(sale.outlet)) + ' · ' + new Date(sale.createdAt).toLocaleString() + '</div><br>' +
      sale.lines.map(function (l) {
        return '<div class="row" style="justify-content:space-between"><span>' + l.qty + ' × ' + esc(l.name) + '</span><span>' + rm(l.gross) + '</span></div>' +
          (l.discount ? '<div class="disc">  ' + esc(l.rule) + ' −' + rm(l.discount) + '</div>' : '');
      }).join('') +
      '<div class="totals"><div class="row"><b>Total</b><b>' + rm(sale.total) + '</b></div>' +
      '<div class="row"><span>Paid by</span><span>' + esc(sale.payment) + '</span></div>' +
      (sale.member ? '<div class="row"><span>Member</span><span>' + esc(sale.member) + '</span></div>' : '') + '</div><br>' +
      (offline ? '<div class="banner off">Saved on this terminal. It will sync to the cloud when the connection is back.</div>' : '<div class="banner" style="background:#DCFCE7;color:#14532D">Saved to the cloud. Stock updated in all channels.</div>') +
      '<button class="btn dark big" id="closeModal">New sale</button></div>';
    m.hidden = false;
    $('#closeModal').onclick = function () { m.hidden = true; var s = $('#scan'); if (s) s.focus(); };
  }

  function renderCheckout(v) {
    if (!S.catalog) { v.innerHTML = '<div class="card">Loading catalog… (needs one connection to download prices and promotion rules)</div>'; return; }
    var p;
    try { p = priced(); } catch (e) { p = { lines: [], subtotal: 0, discount: 0, total: 0 }; toast(e.message, true); }
    var banner = S.simOffline
      ? '<div class="banner off">Offline mode: prices and promotions come from the rules cached on this terminal. Sales are queued and synced later.</div>'
      : (!S.reachable ? '<div class="banner lost">Cannot reach the server (maybe a deployment is running). Keep selling: sales are queued and sync automatically.</div>' : '');
    v.innerHTML = banner + '<div class="grid2">' +
      '<div class="card"><h2>Scan or tap an item</h2>' +
        '<div class="row" style="margin-bottom:12px"><input type="text" id="scan" placeholder="Scan barcode / type SKU and press Enter" style="flex:1" autocomplete="off"></div>' +
        '<div class="products">' + S.catalog.products.map(function (pr) {
          return '<button class="prod" data-sku="' + esc(pr.sku) + '"><div class="n">' + esc(pr.name) + '</div><div class="s">' + esc(pr.sku) + ' · ' + esc(pr.category) + '</div><div class="p">' + rm(pr.price) + '</div></button>';
        }).join('') + '</div></div>' +
      '<div class="card"><div class="row" style="justify-content:space-between"><h2>Cart</h2>' +
        '<div class="row"><button class="btn small" id="undo"' + (S.scans.length ? '' : ' disabled') + '>Undo last scan</button>' +
        '<button class="btn small" id="clear"' + (S.cart.length ? '' : ' disabled') + '>Clear</button></div></div>' +
        (p.lines.length ? '<table><tr><th>Item</th><th>Qty</th><th class="num">Amount</th></tr>' + p.lines.map(function (l) {
          return '<tr class="' + (S.flash === l.sku ? 'flash' : '') + '"><td>' + esc(l.name) + '<div class="s muted small">' + esc(l.sku) + '</div>' +
            (l.discount ? '<div class="disc">' + esc(l.rule) + ' −' + rm(l.discount) + '</div>' : '') + '</td>' +
            '<td><span class="qty"><button data-q="-1" data-sku="' + esc(l.sku) + '">−</button>' + l.qty + '<button data-q="1" data-sku="' + esc(l.sku) + '">+</button></span></td>' +
            '<td class="num">' + rm(l.net) + (l.discount ? '<div class="muted small"><s>' + rm(l.gross) + '</s></div>' : '') + '</td></tr>';
        }).join('') + '</table>' : '<p class="muted">Cart is empty. Scan an item to start.</p>') +
        '<div class="totals"><div class="row"><span>Subtotal</span><span>' + rm(p.subtotal) + '</span></div>' +
        '<div class="row disc"><span>Promotions</span><span>−' + rm(p.discount) + '</span></div>' +
        '<div class="row grand"><span>Total</span><span>' + rm(p.total) + '</span></div></div>' +
        '<label class="f" style="margin-top:12px">Member phone (optional)<input type="text" id="member" placeholder="e.g. 012-3456789" value="' + esc(S.member) + '"></label>' +
        memberLine() +
        '<div class="row" style="margin:12px 0">' + ['Cash', 'Card', 'DuitNow QR'].map(function (m) {
          return '<button class="btn small pay' + (S.payment === m ? ' sel' : '') + '" data-pay="' + m + '">' + m + '</button>';
        }).join('') + '</div>' +
        '<button class="btn primary big" id="payBtn"' + (p.lines.length ? '' : ' disabled') + '>Pay ' + rm(p.total) + '</button>' +
      '</div></div>';
    S.flash = null;
    var scan = $('#scan');
    scan.onkeydown = function (e) { if (e.key === 'Enter') { addSku(scan.value); } };
    scan.focus();
    v.querySelectorAll('.prod').forEach(function (b) { b.onclick = function () { addSku(b.dataset.sku); }; });
    v.querySelectorAll('[data-q]').forEach(function (b) { b.onclick = function () { setQty(b.dataset.sku, Number(b.dataset.q)); }; });
    v.querySelectorAll('[data-pay]').forEach(function (b) { b.onclick = function () { S.payment = b.dataset.pay; renderView(); }; });
    $('#undo').onclick = undoScan;
    $('#clear').onclick = function () { S.cart = []; S.scans = []; S.saleStart = null; renderView(); };
    var mem = $('#member');
    mem.oninput = function () { S.member = mem.value; };
    mem.onchange = lookupMember;
    $('#payBtn').onclick = pay;
  }

  // ---------- RETURNS (3-step guided wizard) ----------
  function renderReturns(v) {
    var R = S.ret;
    var steps = ['1 · Find original receipt', '2 · Select item & reason', '3 · Exchange & settle'];
    var head = '<div class="steps">' + steps.map(function (t, i) {
      var n = i + 1;
      return '<div class="' + (R.result ? 'done' : (n === R.step ? 'on' : (n < R.step ? 'done' : ''))) + '">' + t + '</div>';
    }).join('') + '</div>';
    if (!online()) { v.innerHTML = '<div class="card">' + head + '<div class="banner off">Returns need a connection to check the original sale. Please go back online.</div></div>'; return; }

    if (R.result) {
      var x = R.result;
      v.innerHTML = '<div class="card">' + head + '<h2>Return ' + esc(x.id) + ' completed</h2>' +
        '<p>Refund for returned item: <b>' + rm(x.refund) + '</b> (promotion price actually paid)</p>' +
        (x.exchange ? '<p>Exchange item: ' + esc(x.exchange.name) + ', ' + rm(x.exchange.price) + '</p>' : '') +
        '<p style="font-size:20px"><b>' + (x.balance > 0 ? 'Customer pays ' + rm(x.balance) : 'Refund to customer ' + rm(-x.balance)) + '</b></p>' +
        '<p class="muted">Stock updated: returned item added back' + (x.exchange ? ', exchange item deducted' : '') + ' at ' + esc(outletName(x.outlet)) + '.</p>' +
        '<button class="btn dark" id="again">Start another return</button></div>';
      $('#again').onclick = function () { S.ret = { step: 1, sale: null, sku: null, qty: 1, reason: '', exchangeSku: '', result: null }; renderView(); };
      return;
    }

    if (R.step === 1) {
      v.innerHTML = '<div class="card">' + head + '<h2>Scan or type the receipt number</h2>' +
        '<div class="row"><input type="text" id="rcpt" placeholder="e.g. MVM-ABC12XY" style="flex:1"><button class="btn primary" id="find">Find sale</button></div>' +
        '<h3 style="margin-top:18px">Recent receipts at ' + esc(outletName(S.outlet)) + '</h3><div id="recent" class="muted">Loading…</div></div>';
      var find = function (id) {
        api('GET', '/api/sales/' + encodeURIComponent(id)).then(function (sale) {
          S.ret.sale = sale; S.ret.step = 2; S.ret.sku = null; renderView();
        }).catch(function (e) { toast(e.message, true); });
      };
      $('#find').onclick = function () { find($('#rcpt').value.trim()); };
      $('#rcpt').onkeydown = function (e) { if (e.key === 'Enter') find($('#rcpt').value.trim()); };
      $('#rcpt').focus();
      api('GET', '/api/sales?outlet=' + encodeURIComponent(S.outlet)).then(function (list) {
        $('#recent').innerHTML = list.length ? list.slice(0, 8).map(function (s) {
          return '<button class="btn small" data-id="' + esc(s.id) + '" style="margin:0 6px 6px 0">' + esc(s.id) + ' · ' + rm(s.total) + '</button>';
        }).join('') : 'No sales yet at this outlet.';
        document.querySelectorAll('#recent [data-id]').forEach(function (b) { b.onclick = function () { find(b.dataset.id); }; });
      }).catch(function () {});
      return;
    }

    var sale = R.sale;
    if (R.step === 2) {
      v.innerHTML = '<div class="card">' + head + '<h2>Receipt ' + esc(sale.id) + ' · ' + rm(sale.total) + '</h2>' +
        '<p class="muted">Sold at ' + esc(outletName(sale.outlet)) + ' on ' + new Date(sale.createdAt).toLocaleString() + (sale.member ? ' · member ' + esc(sale.member) : '') + '</p>' +
        '<table><tr><th></th><th>Item</th><th>Bought</th><th>Can return</th><th class="num">Paid per unit</th></tr>' +
        sale.lines.map(function (l) {
          var left = l.qty - (sale.returned[l.sku] || 0);
          return '<tr><td><input type="radio" name="item" value="' + esc(l.sku) + '"' + (left ? '' : ' disabled') + (R.sku === l.sku ? ' checked' : '') + '></td>' +
            '<td>' + esc(l.name) + (l.rule ? '<div class="disc">' + esc(l.rule) + '</div>' : '') + '</td><td>' + l.qty + '</td><td>' + left + '</td><td class="num">' + rm(l.net / l.qty) + '</td></tr>';
        }).join('') + '</table>' +
        '<div class="row" style="margin-top:14px;align-items:flex-end">' +
        '<label class="f">Quantity<input type="number" id="rqty" min="1" value="' + R.qty + '" style="width:90px"></label>' +
        '<label class="f">Reason<select class="field" id="reason"><option value="">Choose…</option>' +
        ['Wrong size', 'Defective item', 'Changed mind', 'Gift exchange'].map(function (r) { return '<option' + (R.reason === r ? ' selected' : '') + '>' + r + '</option>'; }).join('') +
        '</select></label></div>' +
        '<div class="row" style="margin-top:16px"><button class="btn" id="back">Back</button><button class="btn primary" id="next">Next</button></div></div>';
      $('#back').onclick = function () { S.ret.step = 1; renderView(); };
      $('#next').onclick = function () {
        var sel = document.querySelector('input[name=item]:checked');
        var qty = Number($('#rqty').value);
        var reason = $('#reason').value;
        if (!sel) return toast('Select the item being returned', true);
        var line = sale.lines.find(function (l) { return l.sku === sel.value; });
        var left = line.qty - (sale.returned[line.sku] || 0);
        if (!Number.isInteger(qty) || qty < 1 || qty > left) return toast('You can return 1 to ' + left + ' of this item', true);
        if (!reason) return toast('Choose a reason', true);
        S.ret.sku = sel.value; S.ret.qty = qty; S.ret.reason = reason; S.ret.step = 3; renderView();
      };
      return;
    }

    // step 3
    var refund = Core.refundFor(sale, R.sku, R.qty);
    var exPrice = 0;
    if (R.exchangeSku) exPrice = Core.priceCart([{ sku: R.exchangeSku, qty: R.qty }], S.catalog.products, S.catalog.promotions, { member: !!sale.member }).total;
    var balance = Core.round2(exPrice - refund);
    v.innerHTML = '<div class="card">' + head + '<h2>Exchange or refund</h2>' +
      '<p>Returning <b>' + R.qty + ' × ' + esc(product(R.sku).name) + '</b> (' + esc(R.reason) + ')</p>' +
      '<label class="f">Exchange for (optional)<select class="field" id="ex"><option value="">No exchange, refund only</option>' +
      S.catalog.products.map(function (p) { return '<option value="' + esc(p.sku) + '"' + (R.exchangeSku === p.sku ? ' selected' : '') + '>' + esc(p.name) + ' · ' + rm(p.price) + '</option>'; }).join('') +
      '</select></label>' +
      '<div class="totals"><div class="row"><span>Refund value (price paid)</span><span>' + rm(refund) + '</span></div>' +
      '<div class="row"><span>Exchange item</span><span>' + rm(exPrice) + '</span></div>' +
      '<div class="row grand"><span>' + (balance > 0 ? 'Customer pays' : 'Refund to customer') + '</span><span>' + rm(Math.abs(balance)) + '</span></div></div>' +
      '<div class="row" style="margin-top:16px"><button class="btn" id="back">Back</button><button class="btn primary" id="confirm">Confirm &amp; settle</button></div></div>';
    $('#ex').onchange = function () { S.ret.exchangeSku = $('#ex').value; renderView(); };
    $('#back').onclick = function () { S.ret.step = 2; renderView(); };
    $('#confirm').onclick = function () {
      api('POST', '/api/returns', { saleId: sale.id, sku: R.sku, qty: R.qty, reason: R.reason, exchangeSku: R.exchangeSku || null, outlet: S.outlet })
        .then(function (rec) { S.ret.result = rec; renderView(); })
        .catch(function (e) { toast(e.message, true); });
    };
  }

  // ---------- STOCK ----------
  function renderStock(v) {
    if (!online()) { v.innerHTML = '<div class="card"><div class="banner off">Live stock needs a connection. This terminal is offline.</div></div>'; return; }
    v.innerHTML = '<div class="card">Loading live stock…</div>';
    api('GET', '/api/stock').then(function (d) {
      var cell = function (q) {
        var cls = q < 0 ? 'cell-neg' : (q === 0 ? 'cell-out' : (q <= d.threshold ? 'cell-low' : ''));
        var note = q < 0 ? ' (negative)' : (q === 0 ? ' (out)' : (q <= d.threshold ? ' (low)' : ''));
        return '<td class="num ' + cls + '">' + q + '<span class="small">' + note + '</span></td>';
      };
      var label = { negative: 'Negative stock, check for oversell', out: 'Out of stock', low: 'Low stock' };
      v.innerHTML = '<div class="grid2"><div class="stack">' +
        '<div class="card"><h2>One live stock count for every outlet and the online store</h2><div style="overflow-x:auto"><table><tr><th>Item</th>' +
        d.outlets.map(function (o) { return '<th class="num">' + esc(o.id) + '</th>'; }).join('') + '<th class="num">Total</th></tr>' +
        d.rows.map(function (r) {
          return '<tr><td>' + esc(r.name) + '<div class="muted small">' + esc(r.sku) + '</div></td>' + d.outlets.map(function (o) { return cell(r.byOutlet[o.id]); }).join('') + '<td class="num"><b>' + r.total + '</b></td></tr>';
        }).join('') + '</table></div></div>' +
        '<div class="card"><h2>Latest stock movements</h2><table><tr><th>Type</th><th>Item</th><th>Outlet</th><th class="num">Change</th><th>Ref</th></tr>' +
        d.movements.map(function (m) {
          return '<tr><td><span class="tag ' + esc(m.type.replace(/ /g, '-')) + '">' + esc(m.type) + '</span></td><td>' + esc(m.sku) + '</td><td>' + esc(m.outlet) + '</td><td class="num">' + (m.delta > 0 ? '+' : '') + m.delta + '</td><td class="small">' + esc(m.ref) + '</td></tr>';
        }).join('') + '</table></div></div>' +
        '<div class="stack"><div class="card"><h2>Stock alerts</h2>' +
        (d.alerts.length ? d.alerts.map(function (a) {
          return '<div class="alert ' + a.type + '"><b>' + label[a.type] + ':</b> ' + esc(a.name) + ' at ' + esc(a.outlet) + ' (' + a.qty + ')</div>';
        }).join('') : '<p class="muted">No alerts.</p>') + '</div>' +
        '<div class="card"><h2>Inter-outlet transfer</h2>' +
        '<label class="f">Item<select class="field" id="tsku">' + S.catalog.products.map(function (p) { return '<option value="' + esc(p.sku) + '">' + esc(p.name) + '</option>'; }).join('') + '</select></label>' +
        '<div class="row" style="margin-top:8px"><label class="f">From<select class="field" id="tfrom">' + d.outlets.map(function (o) { return '<option>' + esc(o.id) + '</option>'; }).join('') + '</select></label>' +
        '<label class="f">To<select class="field" id="tto">' + d.outlets.map(function (o) { return '<option' + (o.id === S.outlet ? ' selected' : '') + '>' + esc(o.id) + '</option>'; }).join('') + '</select></label>' +
        '<label class="f">Qty<input type="number" id="tqty" value="1" min="1" style="width:70px"></label></div>' +
        '<button class="btn primary" id="tgo" style="margin-top:10px">Transfer stock</button></div>' +
        '<div class="card small muted">Stock is never overwritten. Each sale, return or transfer is saved as a movement (for example −1), and the count is the sum. Two offline terminals selling the last unit are both counted, so the oversell shows up as a negative alert instead of being lost.</div>' +
        '</div></div>';
      $('#tgo').onclick = function () {
        api('POST', '/api/transfers', { sku: $('#tsku').value, from: $('#tfrom').value, to: $('#tto').value, qty: Number($('#tqty').value) })
          .then(function (r) { toast('Transfer ' + r.id + ' recorded'); renderView(); })
          .catch(function (e) { toast(e.message, true); });
      };
    }).catch(function (e) { v.innerHTML = '<div class="card">' + esc(e.message) + '</div>'; });
  }

  // ---------- PROMOTIONS ----------
  function describe(r) {
    var c = r.condition || {};
    var parts = [];
    parts.push(c.sku ? 'item ' + c.sku : (c.category ? c.category : 'all items'));
    if (c.minQty) parts.push('buy ' + c.minQty + ' or more');
    if (c.memberOnly) parts.push('members only');
    if (r.startDate || r.endDate) parts.push((r.startDate || '…') + ' to ' + (r.endDate || '…'));
    var reward = r.reward.type === 'percent' ? r.reward.value + '% off' : 'RM' + r.reward.value + ' off each';
    return reward + ' · ' + parts.join(' · ');
  }
  function renderPromotions(v) {
    var cats = [];
    (S.catalog ? S.catalog.products : []).forEach(function (p) { if (cats.indexOf(p.category) < 0) cats.push(p.category); });
    v.innerHTML = '<div class="grid2"><div class="card"><div class="row" style="justify-content:space-between"><h2>Promotion rules</h2>' +
      '<button class="btn small" id="reload"' + (online() ? '' : ' disabled') + '>Download latest rules to this terminal</button></div>' +
      '<p class="muted small">Rules are cached on each POS terminal, so promotions still work offline.</p>' +
      '<table><tr><th>Rule</th><th>Status</th><th></th></tr>' + S.catalog.promotions.map(function (r) {
        return '<tr><td><b>' + esc(r.name) + '</b><div class="muted small">' + esc(describe(r)) + '</div></td>' +
          '<td><span class="tag ' + (r.active ? 'on' : 'offr') + '">' + (r.active ? 'Active' : 'Inactive') + '</span></td>' +
          '<td><button class="btn small" data-toggle="' + esc(r.id) + '"' + (online() ? '' : ' disabled') + '>' + (r.active ? 'Turn off' : 'Turn on') + '</button></td></tr>';
      }).join('') + '</table></div>' +
      '<div class="card"><h2>New rule (head office, no developer needed)</h2>' +
      '<div class="stack" style="gap:10px">' +
      '<label class="f">Name<input type="text" id="pname" placeholder="e.g. Raya Sale: 15% off Shoes"></label>' +
      '<label class="f">Applies to<select class="field" id="pscope"><option value="">All items</option>' +
      cats.map(function (c) { return '<option value="cat:' + esc(c) + '">Category: ' + esc(c) + '</option>'; }).join('') +
      S.catalog.products.map(function (p) { return '<option value="sku:' + esc(p.sku) + '">Item: ' + esc(p.name) + '</option>'; }).join('') + '</select></label>' +
      '<div class="row"><label class="f">Reward<select class="field" id="ptype"><option value="percent">% off</option><option value="amount">RM off each</option></select></label>' +
      '<label class="f">Value<input type="number" id="pval" value="15" min="1" style="width:90px"></label>' +
      '<label class="f">Min. quantity<input type="number" id="pmin" value="1" min="1" style="width:90px"></label></div>' +
      '<div class="row"><label class="f">Start date<input type="date" id="pstart"></label><label class="f">End date<input type="date" id="pend"></label></div>' +
      '<label class="row small"><input type="checkbox" id="pmem"> Members only</label>' +
      '<button class="btn primary" id="psave"' + (online() ? '' : ' disabled') + '>Publish rule to all outlets</button>' +
      '</div></div></div>';
    v.querySelectorAll('[data-toggle]').forEach(function (b) {
      b.onclick = function () {
        api('POST', '/api/promotions/' + b.dataset.toggle + '/toggle').then(refreshCatalog).then(renderView).catch(function (e) { toast(e.message, true); });
      };
    });
    $('#reload').onclick = function () { refreshCatalog().then(function () { toast('Latest rules downloaded and cached'); renderView(); }).catch(function (e) { toast(e.message, true); }); };
    $('#psave').onclick = function () {
      var scope = $('#pscope').value;
      var cond = { minQty: Number($('#pmin').value), memberOnly: $('#pmem').checked };
      if (scope.indexOf('cat:') === 0) cond.category = scope.slice(4);
      if (scope.indexOf('sku:') === 0) cond.sku = scope.slice(4);
      api('POST', '/api/promotions', {
        name: $('#pname').value, condition: cond, reward: { type: $('#ptype').value, value: Number($('#pval').value) },
        startDate: $('#pstart').value || null, endDate: $('#pend').value || null
      }).then(function (r) { toast('Rule "' + r.name + '" published'); return refreshCatalog(); }).then(renderView).catch(function (e) { toast(e.message, true); });
    };
  }

  // ---------- SALES LOG ----------
  function renderSales(v) {
    var queued = S.queue.length ? '<div class="card" style="margin-bottom:16px"><h2>Waiting to sync on this terminal (' + S.queue.length + ')</h2>' +
      S.queue.map(function (s) { return '<div class="row"><span class="tag offline">QUEUED</span> ' + esc(s.id) + ' · ' + rm(s.total) + '</div>'; }).join('') + '</div>' : '';
    if (!online()) { v.innerHTML = queued + '<div class="card"><div class="banner off">Offline: showing only sales queued on this terminal.</div></div>'; return; }
    api('GET', '/api/sales').then(function (list) {
      v.innerHTML = queued + '<div class="card"><h2>Latest sales in the cloud (all outlets)</h2><table><tr><th>Receipt</th><th>Outlet</th><th>Items</th><th>Payment</th><th class="num">Total</th><th>How</th></tr>' +
        list.map(function (s) {
          return '<tr><td>' + esc(s.id) + '</td><td>' + esc(s.outlet) + '</td><td>' + s.lines.reduce(function (n, l) { return n + l.qty; }, 0) + '</td><td>' + esc(s.payment) + '</td><td class="num">' + rm(s.total) + '</td>' +
            '<td>' + (s.offline ? '<span class="tag offline">Sold offline, synced ' + new Date(s.syncedAt).toLocaleTimeString() + '</span>' : '<span class="tag on">Online</span>') + '</td></tr>';
        }).join('') + '</table>' + (list.length ? '' : '<p class="muted">No sales yet.</p>') + '</div>';
    }).catch(function (e) { v.innerHTML = '<div class="card">' + esc(e.message) + '</div>'; });
  }

  // ---------- view switch ----------
  function renderView() {
    var v = $('#view');
    document.querySelectorAll('#tabs button').forEach(function (b) { b.classList.toggle('active', b.dataset.tab === S.tab); });
    if (!S.catalog) { v.innerHTML = '<div class="card">Connecting to the cloud to download the catalog…</div>'; return; }
    ({ checkout: renderCheckout, returns: renderReturns, stock: renderStock, promotions: renderPromotions, sales: renderSales })[S.tab](v);
  }

  // ---------- wiring ----------
  document.querySelectorAll('#tabs button').forEach(function (b) {
    b.onclick = function () { S.tab = b.dataset.tab; renderView(); };
  });
  $('#outletSelect').onchange = function (e) { S.outlet = e.target.value; save('swift.outlet', S.outlet); renderView(); };
  $('#offlineBtn').onclick = function () {
    S.simOffline = !S.simOffline;
    renderHeader(); renderView();
    if (!S.simOffline) { refreshInfo(); syncQueue(false); }
  };
  $('#syncBtn').onclick = function () { syncQueue(false); };

  renderHeader();
  refreshInfo().then(function () { return refreshCatalog(); }).catch(function () {}).then(renderView);
  // Heartbeat: notices new versions after a deployment and syncs queued sales automatically.
  setInterval(function () { refreshInfo().then(function () { if (S.reachable) syncQueue(true); }); }, 3000);
})();
