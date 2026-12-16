'use strict';

const { app, BrowserWindow, dialog } = require('electron');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');

const port = Number(process.env.NTI_PORT) || 4178;
let serverUrl = `http://127.0.0.1:${port}`;
const startupTimeoutMs = 30000;
let mainWindow;

async function startApplicationServer() {
  if (app.isPackaged) {
    const dataDir = app.getPath('userData');
    await fs.mkdir(dataDir, { recursive: true });
    if (!process.env.QVAS_GTFS_DIR) {
      const gtfsDir = path.join(dataDir, 'SEQ_GTFS');
      const required = ['routes.txt', 'stops.txt', 'trips.txt', 'stop_times.txt', 'calendar.txt', 'calendar_dates.txt'];
      const present = await Promise.all(required.map(file => fs.access(path.join(gtfsDir, file)).then(() => true, () => false)));
      if (!present.every(Boolean)) {
        await fs.mkdir(gtfsDir, { recursive: true });
        for (const file of required) {
          await fs.copyFile(path.join(process.resourcesPath, 'initial-gtfs', file), path.join(gtfsDir, file));
        }
      }
      process.env.QVAS_GTFS_DIR = gtfsDir;
    }
    if (!process.env.NTI_DEVICES_FILE) process.env.NTI_DEVICES_FILE = path.join(dataDir, 'devices.json');
  }
  const { startServer } = require('./server');
  const server = startServer(!app.isPackaged && !process.env.NTI_PORT ? { port: 0 } : {});
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  serverUrl = `http://127.0.0.1:${server.address().port}`;
}

function checkServer() {
  return new Promise((resolve, reject) => {
    const request = http.get(`${serverUrl}/api/health`, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('error', reject);
      response.on('end', () => {
        if (response.statusCode !== 200) {
          reject(new Error(`Health check returned HTTP ${response.statusCode}.`));
          return;
        }
        try {
          const health = JSON.parse(body);
          if (typeof health.ready !== 'boolean' || typeof health.phase !== 'string') {
            reject(new Error('The server did not return NTI health information.'));
            return;
          }
          resolve();
        } catch (error) {
          reject(new Error(`Invalid NTI health response: ${error.message}`));
        }
      });
    });
    request.setTimeout(2000, () => request.destroy(new Error('Health check timed out.')));
    request.on('error', reject);
  });
}

async function waitForServer() {
  const deadline = Date.now() + startupTimeoutMs;
  for (;;) {
    try {
      await checkServer();
      return;
    } catch (error) {
      if (Date.now() >= deadline) {
        throw new Error(`Could not connect to the Queensland NTI server at ${serverUrl}: ${error.message}`);
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 900,
    title: 'Queensland NTI',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.loadURL(serverUrl).catch(error => {
    dialog.showErrorBox('Queensland NTI', `Could not load the kiosk: ${error.message}`);
  });
}

app.whenReady().then(async () => {
  try {
    await startApplicationServer();
    await waitForServer();
    createWindow();
  } catch (error) {
    dialog.showErrorBox('Queensland NTI', error.message);
    app.quit();
  }
});

app.on('window-all-closed', () => app.quit());
