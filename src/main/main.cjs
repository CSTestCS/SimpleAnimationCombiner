// Electron main process: window, native file dialogs and local resource protocol.
const { app, BrowserWindow, dialog, ipcMain, protocol, net, Menu, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

// "sac://res/<encoded directory>/<relative path>" serves textures / .bin files
// that sit next to an imported model.
protocol.registerSchemesAsPrivileged([
  { scheme: 'sac', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

const MODEL_FILTERS = [
  { name: 'Animation files', extensions: ['fbx', 'glb', 'gltf', 'bvh', 'dae', 'pmx', 'pmd', 'vmd'] },
  { name: 'MikuMikuDance (PMX/PMD model, VMD motion)', extensions: ['pmx', 'pmd', 'vmd'] },
  { name: 'All files', extensions: ['*'] },
];

let win;

function createWindow() {
  win = new BrowserWindow({
    width: 1500,
    height: 920,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: '#1b1d22',
    title: 'Simple Animation Combiner',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, '..', '..', 'dist', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
}

function readModel(filePath) {
  const data = fs.readFileSync(filePath);
  return { path: filePath, name: path.basename(filePath), dir: path.dirname(filePath), data };
}

ipcMain.handle('open-model', async (_e, title) => {
  const res = await dialog.showOpenDialog(win, { title: title || 'Import animation', properties: ['openFile'], filters: MODEL_FILTERS });
  if (res.canceled || !res.filePaths.length) return null;
  return readModel(res.filePaths[0]);
});

// Multi-select open: returns an array of files (empty when cancelled).
ipcMain.handle('open-files', async (_e, { title, extensions, multi } = {}) => {
  const filters = extensions && extensions.length
    ? [{ name: extensions.map((x) => x.toUpperCase()).join(' / '), extensions }, { name: 'All files', extensions: ['*'] }]
    : MODEL_FILTERS;
  const res = await dialog.showOpenDialog(win, {
    title: title || 'Import animation',
    properties: multi ? ['openFile', 'multiSelections'] : ['openFile'],
    filters,
  });
  if (res.canceled || !res.filePaths.length) return [];
  return res.filePaths.map(readModel);
});

ipcMain.handle('read-model', async (_e, filePath) => readModel(filePath));

ipcMain.handle('save-file', async (_e, { defaultName, data, filters }) => {
  const res = await dialog.showSaveDialog(win, { defaultPath: defaultName, filters: filters || [{ name: 'FBX', extensions: ['fbx'] }] });
  if (res.canceled || !res.filePath) return null;
  fs.writeFileSync(res.filePath, Buffer.from(data));
  return res.filePath;
});

ipcMain.handle('open-json', async () => {
  const res = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Project', extensions: ['sacproj', 'json'] }] });
  if (res.canceled || !res.filePaths.length) return null;
  return { path: res.filePaths[0], text: fs.readFileSync(res.filePaths[0], 'utf8') };
});

ipcMain.handle('show-error', async (_e, message) => { dialog.showErrorBox('Simple Animation Combiner', String(message)); });

function buildMenu() {
  const send = (cmd) => () => win && win.webContents.send('menu', cmd);
  const template = [
    {
      label: 'File',
      submenu: [
        { label: 'Import Primary Animation (A)…', accelerator: 'CmdOrCtrl+O', click: send('importA') },
        { label: 'Import Secondary Animation (B)…', accelerator: 'CmdOrCtrl+Shift+O', click: send('importB') },
        { type: 'separator' },
        { label: 'Open Project…', click: send('openProject') },
        { label: 'Save Project…', accelerator: 'CmdOrCtrl+S', click: send('saveProject') },
        { type: 'separator' },
        { label: 'Export FBX…', accelerator: 'CmdOrCtrl+E', click: send('export') },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { label: 'Undo', accelerator: 'CmdOrCtrl+Z', click: send('undo') },
        { label: 'Redo', accelerator: 'CmdOrCtrl+Y', click: send('redo') },
        { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Frame Model', accelerator: 'F', click: send('frame') },
        { type: 'separator' },
        { role: 'reload' }, { role: 'toggleDevTools' }, { role: 'togglefullscreen' },
      ],
    },
    { label: 'Help', submenu: [{ label: 'Quick Guide', accelerator: 'F1', click: send('help') }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  protocol.handle('sac', async (request) => {
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const dir = parts.shift() || '';
    const rel = parts.join('/');
    const candidates = [path.resolve(dir, rel), path.join(dir, path.basename(rel.replace(/\\/g, '/')))];
    for (const p of candidates) {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return net.fetch(pathToFileURL(p).toString());
    }
    return new Response('Not found', { status: 404 });
  });
  buildMenu();
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
