'use strict';

// NODE_OPTIONS loads this before the packaged v1.4.0 main module. Keep the
// temporary DevTools endpoint on loopback and do not change the release files.
if (process.type === 'browser') {
  const { app } = require('electron');
  const port = process.env.RGI_E2E_DEVTOOLS_PORT;
  if (!port) throw new Error('RGI_E2E_DEVTOOLS_PORT is required for Playwright.');
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
  app.commandLine.appendSwitch('remote-debugging-port', port);
  app.commandLine.appendSwitch('remote-allow-origins', '*');
}
