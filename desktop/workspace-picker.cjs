'use strict';

// Only the local application's top frame may open an OS dialog.
module.exports = function registerWorkspacePicker({ ipcMain, dialog, getWindow, getUrl, defaultPath }) {
  ipcMain.handle('workspace:pick-folder', async (event) => {
    const win = getWindow();
    let trusted = false;
    try {
      trusted = win && !win.isDestroyed() && event.sender === win.webContents &&
        event.senderFrame === win.webContents.mainFrame &&
        new URL(event.senderFrame.url).origin === new URL(getUrl()).origin;
    } catch { /* Window may have closed while navigation was starting. */ }
    if (!trusted) throw new Error('请从工作台打开文件夹选择器。');
    const result = await dialog.showOpenDialog(win, {
      title: '选择文件夹', buttonLabel: '选择此文件夹', properties: ['openDirectory'], defaultPath: defaultPath(),
    });
    return result.canceled ? null : result.filePaths[0] || null;
  });
};
