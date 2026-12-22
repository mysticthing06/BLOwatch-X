const { app, BrowserWindow, Tray, Menu, nativeImage, shell } = require('electron');
const path = require('path');

let mainWin = null;
let tray = null;
let isQuitting = false;
let bridgeStarted = false;
let bridgeModule = null;

function startBridgeInProcess() {
  if (bridgeStarted) return;
  bridgeStarted = true;
  process.env.BLOWATCH_PORT = '4747';
  process.env.BLOWATCH_REC_DIR = path.join(app.getPath('videos'), 'BLOwatch');
  process.env.BLOWATCH_DATA_DIR = app.getPath('userData');
  try {
    bridgeModule = require(path.join(__dirname, '..', 'server', 'bridge.js'));
    if (bridgeModule && typeof bridgeModule.startServer === 'function') {
      bridgeModule.startServer();
    }
  } catch (err) {
    console.error('[BLOwatch] Köprü başlatma hatası:', err);
  }
}

function createTray() {
  try {
    const iconPath = path.join(__dirname, '..', 'assets', 'icon.png');
    const trayIcon = nativeImage.createFromPath(iconPath).resize({ width: 18, height: 18 });
    tray = new Tray(trayIcon);
    tray.setToolTip('BLOwatch — Kamera Takip ve Kayıt');
    const contextMenu = Menu.buildFromTemplate([
      {
        label: "BLOwatch'ı Aç",
        click: () => {
          if (mainWin) {
            mainWin.show();
            mainWin.focus();
          }
        },
      },
      {
        label: 'Kayıt Klasörünü Aç',
        click: () => {
          if (bridgeModule && bridgeModule.openFolderNative) {
            bridgeModule.openFolderNative(process.env.BLOWATCH_REC_DIR);
          } else {
            shell.openPath(process.env.BLOWATCH_REC_DIR);
          }
        },
      },
      { type: 'separator' },
      {
        label: 'Tamamen Çık',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(contextMenu);
    tray.on('double-click', () => {
      if (mainWin) {
        mainWin.show();
        mainWin.focus();
      }
    });
  } catch (e) {
    console.warn('[BLOwatch] Sistem tepsisi oluşturulamadı:', e.message);
  }
}

function createWindow() {
  mainWin = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 380,
    minHeight: 600,
    backgroundColor: '#070b12',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWin.loadFile(path.join(__dirname, '..', 'web', 'index.html'));

  // Hide to system tray on close so scheduled recordings continue uninterrupted!
  mainWin.on('close', (e) => {
    if (!isQuitting && tray) {
      e.preventDefault();
      mainWin.hide();
    }
  });

  mainWin.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWin) {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
      mainWin.focus();
    }
  });
}

app.whenReady().then(() => {
  startBridgeInProcess();
  createWindow();
  createTray();
  app.on('activate', () => {
    if (mainWin) mainWin.show();
    else createWindow();
  });
});

app.on('before-quit', () => {
  isQuitting = true;
});

app.on('window-all-closed', () => {
  if (isQuitting && process.platform !== 'darwin') app.quit();
});
