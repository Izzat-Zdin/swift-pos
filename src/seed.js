'use strict';
// Sample master data used when an environment starts with an empty database.

const outlets = [
  { id: 'MVM', name: 'Mid Valley Megamall' },
  { id: 'KLCC', name: 'Suria KLCC' },
  { id: 'MLK', name: 'Dataran Pahlawan Melaka' },
  { id: 'WEB', name: 'Online Store' }
];

const products = [
  { sku: 'SH-LOAF-BLK-38', name: 'Leather Loafer Black 38', category: 'Shoes', price: 259 },
  { sku: 'SH-LOAF-BLK-39', name: 'Leather Loafer Black 39', category: 'Shoes', price: 259 },
  { sku: 'SH-SNK-WHT-40', name: 'Court Sneaker White 40', category: 'Shoes', price: 199 },
  { sku: 'SH-HEEL-NUD-37', name: 'Block Heel Nude 37', category: 'Shoes', price: 229 },
  { sku: 'BG-TOTE-TAN', name: 'Structured Tote Tan', category: 'Bags', price: 329 },
  { sku: 'BG-CROSS-BLK', name: 'Mini Crossbody Black', category: 'Bags', price: 189 },
  { sku: 'AC-WALL-BRN', name: 'Bifold Wallet Brown', category: 'Accessories', price: 119 },
  { sku: 'AC-BELT-BLK', name: 'Reversible Belt Black', category: 'Accessories', price: 99 }
];

// Opening stock per outlet, in the same order as `outlets`.
const opening = {
  'SH-LOAF-BLK-38': [4, 3, 2, 6],
  'SH-LOAF-BLK-39': [3, 2, 1, 4],
  'SH-SNK-WHT-40': [6, 5, 3, 8],
  'SH-HEEL-NUD-37': [2, 4, 2, 3],
  'BG-TOTE-TAN': [3, 3, 2, 5],
  'BG-CROSS-BLK': [5, 4, 3, 6],
  'AC-WALL-BRN': [8, 6, 4, 10],
  'AC-BELT-BLK': [7, 5, 4, 9]
};

const promotions = [
  { id: 'P1', name: 'Buy 2 Bags, 20% off', active: true, condition: { category: 'Bags', minQty: 2 }, reward: { type: 'percent', value: 20 } },
  { id: 'P2', name: 'Member Exclusive 10%', active: true, condition: { memberOnly: true }, reward: { type: 'percent', value: 10 } },
  { id: 'P3', name: 'Year-End RM30 off Shoes', active: false, condition: { category: 'Shoes' }, reward: { type: 'amount', value: 30 } }
];

// Sample (made-up) members for development and staging only.
const members = [
  { phone: '0123456789', name: 'Sample Member One', tier: 'Gold', points: 1250 },
  { phone: '0198765432', name: 'Sample Member Two', tier: 'Silver', points: 420 },
  { phone: '0171112222', name: 'Sample Member Three', tier: 'Classic', points: 60 }
];

function create() {
  const at = new Date().toISOString();
  const movements = [];
  Object.keys(opening).forEach(function (sku) {
    opening[sku].forEach(function (qty, i) {
      movements.push({ sku: sku, outlet: outlets[i].id, delta: qty, type: 'RECEIVE', ref: 'GRN-OPENING', at: at });
    });
  });
  return {
    source: 'sample',
    outlets: JSON.parse(JSON.stringify(outlets)),
    products: JSON.parse(JSON.stringify(products)),
    promotions: JSON.parse(JSON.stringify(promotions)),
    members: JSON.parse(JSON.stringify(members)),
    movements: movements,
    sales: [],
    returns: [],
    transfers: []
  };
}

module.exports = { create: create, outlets: outlets, promotions: promotions };
