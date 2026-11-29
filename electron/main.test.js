import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => {
  const appHandlers = new Map();
  const ipcHandleHandlers = new Map();
  const ipcOnHandlers = new Map();
  const windows = [];

  const createWindow = () => {
    const windowHandlers = new Map();
    const webContentsHandlers = new Map();
    const mainFrame = { frameId: 1 };
    const webContents = {
      focus: vi.fn(),
      isDestroyed: vi.fn(() => false),
      mainFrame,
      on: vi.fn((event, handler) => {
        webContentsHandlers.set(event, handler);
      }),
      send: vi.fn(),
      setWindowOpenHandler: vi.fn(handler => {
        webContents.openHandler = handler;
      }),
      openHandler: undefined
    };

    return {
      close: vi.fn(),
      focus: vi.fn(),
      isDestroyed: vi.fn(() => false),
      isMaximized: vi.fn(() => false),
      isMinimized: vi.fn(() => false),
      loadURL: vi.fn(),
      maximize: vi.fn(),
      minimize: vi.fn(),
      on: vi.fn((event, handler) => {
        windowHandlers.set(event, handler);
      }),
      restore: vi.fn(),
      setMenuBarVisibility: vi.fn(),
      show: vi.fn(),
      unmaximize: vi.fn(),
      webContents,
      webContentsHandlers,
      windowHandlers
    };
  };

  const BrowserWindow = vi.fn(function BrowserWindow(options) {
    const window = createWindow();
    window.options = options;
    windows.push(window);
    return window;
  });
  BrowserWindow.fromWebContents = vi.fn(sender => (
    windows.find(window => window.webContents === sender) || null
  ));
  BrowserWindow.getAllWindows = vi.fn(() => windows);

  const app = {
    exit: vi.fn(),
    getPath: vi.fn(() => '/tmp/openai-studio-electron-test'),
    isPackaged: true,
    on: vi.fn((event, handler) => {
      appHandlers.set(event, handler);
    }),
    quit: vi.fn(),
    requestSingleInstanceLock: vi.fn(() => true),
    setAppUserModelId: vi.fn(),
    whenReady: vi.fn(() => Promise.resolve())
  };
  const clipboard = {
    writeText: vi.fn()
  };
  const dialog = {
    showOpenDialog: vi.fn()
  };
  const ipcMain = {
    handle: vi.fn((channel, handler) => {
      ipcHandleHandlers.set(channel, handler);
    }),
    on: vi.fn((channel, handler) => {
      ipcOnHandlers.set(channel, handler);
    })
  };
  const Menu = {
    buildFromTemplate: vi.fn(() => ({
      popup: vi.fn()
    }))
  };
  const session = {
    defaultSession: {
      webRequest: {
        onHeadersReceived: vi.fn(handler => {
          session.headersHandler = handler;
        })
      }
    },
    headersHandler: undefined
  };
  const shell = {
    openExternal: vi.fn().mockResolvedValue(undefined)
  };

  return {
    app,
    appHandlers,
    BrowserWindow,
    clipboard,
    dialog,
    ipcHandleHandlers,
    ipcMain,
    ipcOnHandlers,
    Menu,
    session,
    shell,
    windows
  };
});

vi.mock('electron', () => ({
  app: harness.app,
  BrowserWindow: harness.BrowserWindow,
  clipboard: harness.clipboard,
  dialog: harness.dialog,
  ipcMain: harness.ipcMain,
  Menu: harness.Menu,
  session: harness.session,
  shell: harness.shell
}));

describe('Electron main-process policy', () => {
  beforeEach(() => {
    vi.resetModules();
    harness.appHandlers.clear();
    harness.ipcHandleHandlers.clear();
    harness.ipcOnHandlers.clear();
    harness.windows.length = 0;
    harness.session.headersHandler = undefined;
    vi.clearAllMocks();
    harness.app.isPackaged = true;
    harness.app.requestSingleInstanceLock.mockReturnValue(true);
    harness.app.whenReady.mockReturnValue(Promise.resolve());
    harness.BrowserWindow.getAllWindows.mockImplementation(
      () => harness.windows
    );
    harness.BrowserWindow.fromWebContents.mockImplementation(sender => (
      harness.windows.find(window => window.webContents === sender) || null
    ));
  });

  const loadMain = async () => {
    await import('./main.js');
    await vi.waitFor(() => {
      expect(harness.windows.length).toBe(1);
    });

    const window = harness.windows[0];
    if (!window) throw new Error('Electron main window was not created.');
    return window;
  };

  const trustedSenderEvent = (window) => ({
    sender: window.webContents,
    senderFrame: window.webContents.mainFrame
  });

  it('creates a sandboxed isolated renderer and keeps navigation, webviews, and CSP under policy', async () => {
    const window = await loadMain();
    const options = harness.BrowserWindow.mock.calls[0][0];

    expect(options).toMatchObject({
      frame: false,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true
      }
    });
    expect(options.webPreferences.preload).toMatch(/electron[/\\]preload\.cjs$/);

    const webviewEvent = { preventDefault: vi.fn() };
    window.webContentsHandlers.get('will-attach-webview')(webviewEvent);
    expect(webviewEvent.preventDefault).toHaveBeenCalledTimes(1);

    const appUrl = window.loadURL.mock.calls[0][0];
    const headersHandler = harness.session.headersHandler;
    expect(headersHandler).toEqual(expect.any(Function));

    const appResponseCallback = vi.fn();
    headersHandler(
      { url: appUrl, responseHeaders: { 'Content-Type': ['text/html'] } },
      appResponseCallback
    );
    const appCsp = appResponseCallback.mock.calls[0][0].responseHeaders['Content-Security-Policy'][0];
    expect(appCsp).toContain("script-src 'self'");
    expect(appCsp).toContain("img-src 'self' data: blob:");
    expect(appCsp).toContain("connect-src 'self' https://api.openai.com");
    expect(appCsp).toContain("frame-ancestors 'none'");

    const externalHeaders = { 'Content-Type': ['application/json'] };
    const externalResponseCallback = vi.fn();
    headersHandler(
      { url: 'https://api.openai.com/v1/responses', responseHeaders: externalHeaders },
      externalResponseCallback
    );
    expect(externalResponseCallback).toHaveBeenCalledWith({
      responseHeaders: externalHeaders
    });

    const openHandler = window.webContents.openHandler;
    expect(openHandler({ url: 'https://example.com/docs' })).toEqual({
      action: 'deny'
    });
    expect(harness.shell.openExternal).toHaveBeenCalledWith(
      'https://example.com/docs'
    );
    harness.shell.openExternal.mockClear();
    expect(openHandler({ url: 'file:///tmp/untrusted.html' })).toEqual({
      action: 'deny'
    });
    expect(harness.shell.openExternal).not.toHaveBeenCalled();

    const navigate = window.webContentsHandlers.get('will-navigate');
    const sameDocumentEvent = { preventDefault: vi.fn() };
    navigate(sameDocumentEvent, `${appUrl}#response`);
    expect(sameDocumentEvent.preventDefault).not.toHaveBeenCalled();

    const externalEvent = { preventDefault: vi.fn() };
    navigate(externalEvent, 'https://example.com/elsewhere');
    expect(externalEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(harness.shell.openExternal).toHaveBeenCalledWith(
      'https://example.com/elsewhere'
    );

    harness.shell.openExternal.mockClear();
    const localFileEvent = { preventDefault: vi.fn() };
    navigate(localFileEvent, 'file:///tmp/another.html');
    expect(localFileEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(harness.shell.openExternal).not.toHaveBeenCalled();
  });

  it('claims the Windows application identity and its own taskbar icon', async () => {
    await loadMain();

    expect(harness.app.setAppUserModelId).toHaveBeenCalledWith(
      'com.openaistudio.app'
    );

    const options = harness.BrowserWindow.mock.calls[0][0];
    expect(options.icon).toMatch(
      process.platform === 'win32'
        ? /dist[/\\]icons[/\\]icon\.ico$/
        : /dist[/\\]icons[/\\]icon-512\.png$/
    );
  });

  it('restores main-window and web-content focus after a renderer file dialog', async () => {
    const window = await loadMain();
    const restoreFocus = harness.ipcHandleHandlers.get(
      'window-restore-focus-after-dialog'
    );

    await restoreFocus(trustedSenderEvent(window));

    expect(window.show).toHaveBeenCalledTimes(1);
    expect(window.focus).toHaveBeenCalledTimes(1);
    expect(window.webContents.focus).toHaveBeenCalledTimes(1);
    expect(() => restoreFocus({ sender: {} })).toThrow('untrusted renderer');
    expect(() => restoreFocus({
      sender: window.webContents,
      senderFrame: { frameId: 2 }
    })).toThrow('untrusted renderer');
  });

  it('validates main-window and main-frame sender identity for clipboard and window controls', async () => {
    const window = await loadMain();
    const writeClipboard = harness.ipcHandleHandlers.get('clipboard-write-text');
    const isMaximized = harness.ipcHandleHandlers.get('window-is-maximized');
    const minimize = harness.ipcOnHandlers.get('window-minimize');
    const maximize = harness.ipcOnHandlers.get('window-maximize');
    const closeWindow = harness.ipcOnHandlers.get('window-close');

    const subframeEvent = {
      sender: window.webContents,
      senderFrame: { frameId: 2 }
    };
    const unknownEvent = { sender: {}, senderFrame: window.webContents.mainFrame };

    expect(() => writeClipboard(unknownEvent, 'secret')).toThrow('untrusted renderer');
    expect(() => writeClipboard(subframeEvent, 'secret')).toThrow('untrusted renderer');
    expect(harness.clipboard.writeText).not.toHaveBeenCalled();

    writeClipboard(trustedSenderEvent(window), 'copied text');
    expect(harness.clipboard.writeText).toHaveBeenCalledWith('copied text');

    expect(() => isMaximized(unknownEvent)).toThrow('untrusted renderer');
    expect(() => isMaximized(subframeEvent)).toThrow('untrusted renderer');
    expect(isMaximized(trustedSenderEvent(window))).toBe(false);

    minimize(subframeEvent);
    maximize(subframeEvent);
    closeWindow(subframeEvent);
    expect(window.minimize).not.toHaveBeenCalled();
    expect(window.maximize).not.toHaveBeenCalled();
    expect(window.close).not.toHaveBeenCalled();

    minimize(trustedSenderEvent(window));
    maximize(trustedSenderEvent(window));
    closeWindow(trustedSenderEvent(window));
    expect(window.minimize).toHaveBeenCalledTimes(1);
    expect(window.maximize).toHaveBeenCalledTimes(1);
    expect(window.close).toHaveBeenCalledTimes(1);
  });

  it('deduplicates close requests and allows the renderer to cancel or confirm', async () => {
    const window = await loadMain();
    const close = window.windowHandlers.get('close');
    const firstCloseEvent = { preventDefault: vi.fn() };

    close(firstCloseEvent);
    close({ preventDefault: vi.fn() });
    expect(firstCloseEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(window.webContents.send).toHaveBeenCalledTimes(1);
    expect(window.webContents.send).toHaveBeenCalledWith(
      'window-close-requested'
    );

    const cancel = harness.ipcOnHandlers.get('window-close-cancelled');
    cancel(trustedSenderEvent(window));
    close({ preventDefault: vi.fn() });
    expect(window.webContents.send).toHaveBeenCalledTimes(2);

    const confirm = harness.ipcOnHandlers.get('window-close-confirmed');
    confirm(trustedSenderEvent(window));
    expect(window.close).toHaveBeenCalledTimes(1);

    const confirmedCloseEvent = { preventDefault: vi.fn() };
    close(confirmedCloseEvent);
    expect(confirmedCloseEvent.preventDefault).not.toHaveBeenCalled();
  });

  it('completes a pending close when the renderer crashes or hangs', async () => {
    const crashed = await loadMain();
    crashed.windowHandlers.get('close')({ preventDefault: vi.fn() });
    expect(crashed.close).not.toHaveBeenCalled();
    crashed.webContentsHandlers.get('render-process-gone')();
    expect(crashed.close).toHaveBeenCalledTimes(1);
    // Nothing can answer any more, so later close attempts finish at once.
    crashed.windowHandlers.get('close')({ preventDefault: vi.fn() });
    expect(crashed.webContents.send).toHaveBeenCalledTimes(1);

    vi.resetModules();
    harness.windows.length = 0;
    harness.appHandlers.clear();
    harness.ipcOnHandlers.clear();
    const hung = await loadMain();
    hung.windowHandlers.get('unresponsive')();
    expect(hung.close).not.toHaveBeenCalled();
    hung.windowHandlers.get('close')({ preventDefault: vi.fn() });
    hung.windowHandlers.get('unresponsive')();
    expect(hung.close).toHaveBeenCalledTimes(1);
  });

  it('discards a pending close on reload and re-sends it once the listener is ready', async () => {
    const window = await loadMain();
    const close = window.windowHandlers.get('close');
    const listenerReady = harness.ipcOnHandlers.get('window-close-listener-ready');

    listenerReady(trustedSenderEvent(window));
    expect(window.webContents.send).not.toHaveBeenCalled();

    close({ preventDefault: vi.fn() });
    listenerReady(trustedSenderEvent(window));
    expect(window.webContents.send).toHaveBeenCalledTimes(2);

    window.webContentsHandlers.get('did-start-loading')();
    listenerReady(trustedSenderEvent(window));
    expect(window.webContents.send).toHaveBeenCalledTimes(2);
    close({ preventDefault: vi.fn() });
    expect(window.webContents.send).toHaveBeenCalledTimes(3);
    expect(window.close).not.toHaveBeenCalled();
  });

  it('waits for renderer confirmation before completing an application quit', async () => {
    const window = await loadMain();
    const beforeQuit = harness.appHandlers.get('before-quit');
    const event = { preventDefault: vi.fn() };

    beforeQuit(event);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(window.webContents.send).toHaveBeenCalledWith(
      'window-close-requested'
    );
    expect(harness.app.quit).not.toHaveBeenCalled();

    const confirm = harness.ipcOnHandlers.get('window-close-confirmed');
    confirm(trustedSenderEvent(window));
    expect(harness.app.quit).toHaveBeenCalledTimes(1);
    expect(window.close).not.toHaveBeenCalled();
  });

  it('keeps backup IPC scoped to the main renderer main frame and managed filenames', async () => {
    const window = await loadMain();
    const status = harness.ipcHandleHandlers.get('backup-destination-status');
    const startWrite = harness.ipcHandleHandlers.get('backup-write-start');

    expect(() => status({ sender: {} })).toThrow('untrusted renderer');
    expect(() => status({
      sender: window.webContents,
      senderFrame: { frameId: 2 }
    })).toThrow('untrusted renderer');
    await expect(startWrite(
      trustedSenderEvent(window),
      '../outside.zip'
    )).rejects.toThrow('filename is invalid');
  });

  it.each(['did-start-loading', 'render-process-gone', 'closed'])(
    'aborts open backup writes and cleans up partial files on %s',
    async lifecycleEvent => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openai-studio-main-backup-'));
      const userData = path.join(root, 'user-data');
      const backupsDir = path.join(root, 'backups');
      await fs.mkdir(userData);
      await fs.mkdir(backupsDir);
      harness.app.getPath.mockReturnValue(userData);
      harness.dialog.showOpenDialog.mockResolvedValueOnce({
        canceled: false,
        filePaths: [backupsDir]
      });

      try {
        const window = await loadMain();
        const senderEvent = trustedSenderEvent(window);
        const choose = harness.ipcHandleHandlers.get('backup-choose-directory');
        const startWrite = harness.ipcHandleHandlers.get('backup-write-start');
        const writeChunk = harness.ipcHandleHandlers.get('backup-write-chunk');

        await expect(choose(senderEvent)).resolves.toBe(true);
        const writeId = await startWrite(
          senderEvent,
          'openai-studio-backup-2026-07-29T12-00-00-000Z-lifecycle_id.zip'
        );
        await writeChunk(senderEvent, writeId, new Uint8Array([1, 2, 3]));
        expect((await fs.readdir(backupsDir)).some(name => name.startsWith('.openai-studio-backup-partial-')))
          .toBe(true);

        if (lifecycleEvent === 'closed') {
          window.windowHandlers.get('closed')();
        } else {
          window.webContentsHandlers.get(lifecycleEvent)();
        }

        await vi.waitFor(async () => {
          expect(await fs.readdir(backupsDir)).toEqual([]);
        });
        await expect(writeChunk(senderEvent, writeId, new Uint8Array([4])))
          .rejects.toThrow(
            lifecycleEvent === 'closed'
              ? 'untrusted renderer'
              : 'Backup write session is invalid.'
          );
      } finally {
        harness.app.getPath.mockReturnValue('/tmp/openai-studio-electron-test');
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  );
});
