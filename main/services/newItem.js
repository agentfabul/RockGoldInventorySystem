'use strict';
/**
 * OPTION C – New Item Registration: a single item bought for the first time.
 * Same duplicate / similar-name rules as Initial Stock.
 */
const purchase = require('./purchase');

function submit(ctx, p = {}) {
  const line = {
    itemName: p.itemName, categoryId: p.categoryId, unit: p.unit, quantity: p.quantity, unitPrice: p.unitPrice,
    expirationDate: p.expirationDate, minimumStock: p.minimumStock, description: p.description, remarks: p.lineRemarks
  };
  return purchase.record(ctx, 'NEW_ITEM', Object.assign({}, p, { lines: [line] }));
}

module.exports = { submit };
