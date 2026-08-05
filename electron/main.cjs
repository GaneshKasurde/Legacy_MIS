const { app, BrowserWindow } = require('electron');
const path = require('path');

let mainWindow;
let server;

async function startServer() {
    const expressApp = require(path.join(__dirname, '..', 'server', 'launcher.cjs'));
    return new Promise((resolve) => {
        server = expressApp.listen(4000, () => {
            console.log('Server started on http://localhost:4000');
            resolve();
        });
    });
}

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1400,
        height: 900,
        minWidth: 900,
        minHeight: 600,
        title: 'Tally DB',
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true
        }
    });

    mainWindow.loadURL('http://localhost:4000');
    mainWindow.on('closed', () => { mainWindow = null; });
}

app.whenReady().then(async () => {
    await startServer();
    createWindow();
    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('window-all-closed', () => {
    if (server) server.close();
    if (process.platform !== 'darwin') app.quit();
});
