// SWIFT-POS core business rules.
// Shared by the server and the browser POS, so pricing works the same offline.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SwiftCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function round2(n) {
    return Math.round(n * 100) / 100;
  }

  function lineMatches(rule, line, product) {
    const c = rule.condition || {};
    if (c.sku && c.sku !== line.sku) return false;
    if (c.category && c.category !== product.category) return false;
    return true;
  }

  // Flexible promotion engine.
  // Each active rule is checked against the cart; every line keeps the single
  // best discount it qualifies for (discounts are not stacked).
  function priceCart(cart, products, rules, opts) {
    opts = opts || {};
    const member = !!opts.member;
    const today = opts.date || new Date().toISOString().slice(0, 10);
    const bySku = {};
    products.forEach(function (p) { bySku[p.sku] = p; });

    const lines = cart.map(function (item) {
      const p = bySku[item.sku];
      if (!p) throw new Error('Unknown SKU: ' + item.sku);
      if (!Number.isInteger(item.qty) || item.qty <= 0) throw new Error('Quantity must be a whole number above zero');
      return {
        sku: item.sku, name: p.name, qty: item.qty, unitPrice: p.price,
        gross: round2(p.price * item.qty), discount: 0, rule: null, net: 0
      };
    });

    (rules || []).forEach(function (rule) {
      if (!rule.active) return;
      const c = rule.condition || {};
      if (c.memberOnly && !member) return;
      if (rule.startDate && today < rule.startDate) return;
      if (rule.endDate && today > rule.endDate) return;
      const matching = lines.filter(function (l) { return lineMatches(rule, l, bySku[l.sku]); });
      const qty = matching.reduce(function (s, l) { return s + l.qty; }, 0);
      if (!matching.length || qty < (c.minQty || 1)) return;
      matching.forEach(function (l) {
        let d = rule.reward.type === 'percent'
          ? l.gross * rule.reward.value / 100
          : rule.reward.value * l.qty;
        d = round2(Math.min(d, l.gross));
        if (d > l.discount) { l.discount = d; l.rule = rule.name; }
      });
    });

    lines.forEach(function (l) { l.net = round2(l.gross - l.discount); });
    const subtotal = round2(lines.reduce(function (s, l) { return s + l.gross; }, 0));
    const discount = round2(lines.reduce(function (s, l) { return s + l.discount; }, 0));
    return { lines: lines, subtotal: subtotal, discount: discount, total: round2(subtotal - discount) };
  }

  // Omnichannel stock: the stock figure is never overwritten.
  // It is always the sum of stock movements (+ receive, - sale, +/- transfer),
  // so two offline terminals selling the same item are both counted.
  function stockLevels(movements) {
    const levels = {};
    movements.forEach(function (m) {
      const key = m.sku + '|' + m.outlet;
      levels[key] = (levels[key] || 0) + m.delta;
    });
    return levels;
  }

  function saleMovements(sale) {
    return sale.lines.map(function (l) {
      return { sku: l.sku, outlet: sale.outlet, delta: -l.qty, type: 'SALE', ref: sale.id, at: sale.createdAt };
    });
  }

  // Refund is based on the promotion price actually paid, not the shelf price.
  function refundFor(sale, sku, qty) {
    const line = sale.lines.find(function (l) { return l.sku === sku; });
    if (!line) throw new Error('Item is not in the original sale');
    if (!Number.isInteger(qty) || qty <= 0 || qty > line.qty) throw new Error('Return quantity is not valid');
    return round2(line.net / line.qty * qty);
  }

  return { priceCart: priceCart, stockLevels: stockLevels, saleMovements: saleMovements, refundFor: refundFor, round2: round2 };
});
