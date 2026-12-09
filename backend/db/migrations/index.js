'use strict';
/** Ordered list of schema migrations. Append new files; never edit applied ones. */
module.exports = [
  require('./001_initial'),
  require('./002_sites'),
  require('./003_item_delete')
];
