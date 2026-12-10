'use strict';

// Keep Playwright runs completely separate from the user's real app data and
// prevent legacy-data migration from reading the user's normal appData folder.
const path = require('node:path');
const { app } = require('electron');

const testData = process.env.RGI_E2E_USER_DATA;
const devtoolsPort = process.env.RGI_E2E_DEVTOOLS_PORT;
if (!testData || !devtoolsPort) throw new Error('The isolated Playwright environment is not configured.');

app.setPath('userData', testData);
app.setPath('appData', path.join(testData, 'appData'));
app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
app.commandLine.appendSwitch('remote-debugging-port', devtoolsPort);
app.commandLine.appendSwitch('remote-allow-origins', '*');
require('../../../electron/main.js');
