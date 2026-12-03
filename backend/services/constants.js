'use strict';

const TXN = {
  INITIAL: 'INITIAL STOCK',
  ADDITIONAL: 'ADDITIONAL STOCK',
  NEW_ITEM: 'NEW ITEM REGISTRATION',
  STOCK_OUT: 'STOCK OUT',
  ADJ_IN: 'ADJUSTMENT IN',
  ADJ_OUT: 'ADJUSTMENT OUT',
  CLOSING: 'MONTHLY CLOSING'
};
const TXN_TYPES = Object.values(TXN);
const IN_TYPES = [TXN.INITIAL, TXN.ADDITIONAL, TXN.NEW_ITEM, TXN.ADJ_IN];
const OUT_TYPES = [TXN.STOCK_OUT, TXN.ADJ_OUT];

/** stock_type values on stock_in / purchase_details rows. */
const STOCK_TYPE = { INITIAL: 'INITIAL', ADDITIONAL: 'ADDITIONAL', NEW_ITEM: 'NEW_ITEM' };

const ADJUSTMENT_TYPES = ['Spoiled', 'Expired', 'Damaged', 'Lost', 'Physical Count Correction', 'Other'];
const DECREASE_ONLY_TYPES = ['Spoiled', 'Expired', 'Damaged', 'Lost'];

const ROLES = { ADMIN: 'ADMIN', STAFF: 'STAFF' };

const DEFAULT_CATEGORIES = [
  'Rice and Grains', 'Meat and Poultry', 'Seafood', 'Vegetables', 'Fruits', 'Dairy and Eggs',
  'Condiments and Sauces', 'Cooking Ingredients', 'Beverages', 'Snacks and Biscuits', 'Frozen Goods',
  'Baking Ingredients', 'Packaging Materials', 'Cleaning Supplies', 'Other Supplies'
];

const DEFAULT_UNITS = ['kg', 'g', 'L', 'mL', 'pcs', 'packs', 'boxes', 'cans', 'bottles', 'sacks', 'trays',
  'dozens', 'bundles', 'rolls', 'gallons', 'bars', 'sachets', 'jars'];

const DEFAULT_SUPPLIER = 'General Market (Walk-in)';

/** Editable settings: key -> [default, type, description]. */
const DEFAULT_SETTINGS = {
  CANTEEN_NAME: ['Canteen', 'text', 'Canteen name shown on reports and the title bar'],
  CURRENCY_SYMBOL: ['₱', 'text', 'Currency symbol'],
  EXPIRY_WARNING_DAYS: ['7', 'int', 'Days before expiry to flag EXPIRING SOON'],
  EXPIRY_NOTICE_DAYS: ['30', 'int', 'Days before expiry to include in report expiration summaries'],
  BLOCK_EXPIRED_CONSUMPTION: ['TRUE', 'bool', 'Exclude expired batches from Stock Out (discard them with an Expired adjustment)'],
  ALLOW_FUTURE_DATES: ['FALSE', 'bool', 'Allow transactions dated after today'],
  IDLE_LOCK_MINUTES: ['15', 'int', 'Minutes of inactivity before the app locks and returns to the login screen'],
  PREPARED_BY: ['', 'text', 'Report signatory: Prepared By'],
  CHECKED_BY: ['', 'text', 'Report signatory: Checked By'],
  APPROVED_BY: ['', 'text', 'Report signatory: Approved By']
};

const LOCKOUT = { MAX_ATTEMPTS: 5, MINUTES: 15 };

module.exports = {
  TXN, TXN_TYPES, IN_TYPES, OUT_TYPES, STOCK_TYPE, ADJUSTMENT_TYPES, DECREASE_ONLY_TYPES, ROLES,
  DEFAULT_CATEGORIES, DEFAULT_UNITS, DEFAULT_SUPPLIER, DEFAULT_SETTINGS, LOCKOUT
};
