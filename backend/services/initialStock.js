'use strict';
/**
 * OPTION A – Initial Stock: first recorded purchase of items not yet in the
 * masterlist (multi-line). Existing names are rejected (→ Additional Stock);
 * similar names require explicit confirmation.
 */
const purchase = require('./purchase');

function submit(ctx, p = {}) {
  return purchase.record(ctx, 'INITIAL', p);
}

module.exports = { submit };
