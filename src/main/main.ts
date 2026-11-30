import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  net,
  protocol,
  session,
} from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import { randomBytes } from 'node:crypto';
import {
  chmod,
  readFile as readStoredFile,
  realpath,
  writeFile,
} from 'node:fs/promises';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BridgeServer } from '../bridge/bridge-server.js';
import { ChatService } from '../jobs/chat-service.js';
import { NotebookStore } from '../notebook/notebook-store.js';
import { isAvailable, ProjectRegistry } from '../projects/project-registry.js';
import { CodexRuntime } from '../runtime/codex/codex-runtime.js';
import { findCodex } from '../runtime/codex/find-codex.js';
import { demoRuntime } from '../runtime/demo-runtime.js';
import type { Project } from '../shared/desktop-api.js';
import { validFileSource } from '../shared/file-excerpt.js';
import {
  listDirectory,
  readFile,
  saveFile,
} from '../workspace/workspace-files.js';

const homeUrl = 'resos://app/index.html';
const assets = new Set([
  '/index.html',
  '/styles.css',
  '/renderer.js',
  '/theme.js',
]);

protocol.registerSchemesAsPrivileged([
  { scheme: 'resos', privileges: { standard: true, secure: true } },
]);

function registerDesktopHandlers(
  window: BrowserWindow,
  registry: ProjectRegistry,
  chats: ChatService,
  runtimeMode: 'demo' | 'codex',
): void {
  function requireAppFrame(event: IpcMainInvokeEvent): void {
    const frame = event.senderFrame;
    if (
      event.sender !== window.webContents ||
      frame?.parent !== null ||
      frame.url !== homeUrl
    ) {
      throw new Error('Request did not originate from the ResOS window.');
    }
  }

  async function projectFor(
    event: IpcMainInvokeEvent,
    id: unknown,
  ): Promise<Project> {
    requireAppFrame(event);
    if (typeof id !== 'string' || id.length > 128)
      throw new Error('Invalid project ID.');
    const project = (await registry.list()).find((entry) => entry.id === id);
    if (!project) throw new Error('Project not found.');
    return project;
  }

  async function availableProject(
    event: IpcMainInvokeEvent,
    id: unknown,
  ): Promise<Project> {
    const project = await projectFor(event, id);
    if (!(await isAvailable(project.root)))
      throw new Error('Locate the project folder before continuing.');
    return project;
  }

  let pendingWorkspaceChange: Promise<unknown> = Promise.resolve();
  function changeWorkspace<T>(operation: () => Promise<T>): Promise<T> {
    const change = pendingWorkspaceChange.then(operation);
    pendingWorkspaceChange = change.catch(() => {});
    return change;
  }

  ipcMain.handle('workspace:list', async (event, id, path) =>
    listDirectory((await availableProject(event, id)).root, path),
  );
  ipcMain.handle('workspace:read', async (event, id, path) =>
    readFile((await availableProject(event, id)).root, path),
  );
  ipcMain.handle('workspace:save', (event, id, path, revision, text) =>
    changeWorkspace(async () =>
      saveFile((await availableProject(event, id)).root, path, revision, text),
    ),
  );

  ipcMain.handle('projects:available', async (event, id) =>
    isAvailable((await projectFor(event, id)).root),
  );
  ipcMain.handle('projects:pin', (event, id, pinned) =>
    changeWorkspace(async () => {
      const project = await projectFor(event, id);
      if (typeof pinned !== 'boolean') throw new Error('Invalid pin state.');
      return registry.pin(project.id, pinned);
    }),
  );
  ipcMain.handle('projects:remove', (event, id) =>
    changeWorkspace(async () => {
      const project = await projectFor(event, id);
      if (chats.isRunning(project.id))
        throw new Error(
          'Stop or wait for the running response before removing this project.',
        );
      await registry.remove(project.id);
    }),
  );
  ipcMain.handle('projects:locate', async (event, id) => {
    const project = await projectFor(event, id);
    if (chats.isRunning(project.id))
      throw new Error('Wait for the running response before relinking.');
    const choice = await dialog.showOpenDialog(window, {
      title: 'Locate Project Folder',
      properties: ['openDirectory'],
    });
    const folder = choice.filePaths[0];
    if (choice.canceled || !folder) return null;
    return changeWorkspace(() => {
      if (chats.isRunning(project.id))
        throw new Error('Wait for the running response before relinking.');
      return registry.relink(project.id, folder);
    });
  });

  ipcMain.handle('chats:list', async (event, id) =>
    chats.list((await projectFor(event, id)).id),
  );
  ipcMain.handle('chats:delete', (event, id, chatId) =>
    changeWorkspace(async () => {
      if (typeof chatId !== 'string' || !chatId || chatId.length > 128)
        throw new Error('Invalid chat ID.');
      return chats.deleteChat((await projectFor(event, id)).id, chatId);
    }),
  );
  ipcMain.handle('chats:create', async (event, id) =>
    chats.create((await projectFor(event, id)).id),
  );
  ipcMain.handle('chats:create-file', (event, id, source) =>
    changeWorkspace(async () => {
      const project = await availableProject(event, id);
      if (!validFileSource(source)) throw new Error('Invalid file source.');
      if (!source.excerpt) await readFile(project.root, source.path);
      return chats.createFileChat(project.id, source);
    }),
  );
  ipcMain.handle('chats:file-notes', async (event, id) =>
    chats.listFileNotes((await projectFor(event, id)).id),
  );
  ipcMain.handle('chats:file-note', async (event, id, excerpt, text) =>
    chats.addFileNote((await projectFor(event, id)).id, excerpt, text),
  );
  ipcMain.handle(
    'chats:preview-context',
    async (event, id, chatId, question, excerpts, passages, options) => {
      if (typeof chatId !== 'string' || chatId.length > 128)
        throw new Error('Invalid chat ID.');
      return chats.preview(
        await availableProject(event, id),
        chatId,
        question,
        excerpts,
        passages,
        options,
      );
    },
  );
  ipcMain.handle('chats:harness-catalog', async (event, id) =>
    chats.harnessCatalog((await availableProject(event, id)).root),
  );
  ipcMain.handle('chats:integrations', async (event, id) =>
    chats.integrationInventory(await availableProject(event, id)),
  );
  ipcMain.handle('chats:skills', async (event, id) =>
    chats.listSkills(await availableProject(event, id)),
  );
  ipcMain.handle(
    'chats:steer',
    async (event, id, chatId, jobId, turnId, requestId, text, skills) =>
      chats.steer(
        (await availableProject(event, id)).id,
        chatId,
        jobId,
        turnId,
        requestId,
        text,
        skills,
      ),
  );
  ipcMain.handle('chats:questions', async (event, id) =>
    chats.listQuestions((await projectFor(event, id)).id),
  );
  ipcMain.handle(
    'chats:answer',
    async (event, id, chatId, requestId, answers) =>
      chats.answerQuestions(
        (await projectFor(event, id)).id,
        chatId,
        requestId,
        answers,
      ),
  );
  ipcMain.handle('chats:lookup-supported', (event) => {
    requireAppFrame(event);
    return chats.supportsNotebookLookup();
  });
  ipcMain.handle(
    'chats:send',
    (event, id, chatId, question, requestId, excerpts, passages, options) =>
      changeWorkspace(async () => {
        if (typeof chatId !== 'string' || chatId.length > 128)
          throw new Error('Invalid chat ID.');
        await chats.send(
          await availableProject(event, id),
          chatId,
          question,
          requestId,
          excerpts,
          passages,
          options,
        );
      }),
  );

  ipcMain.handle('chats:revise', async (event, id, address, text) =>
    chats.reviseMessage((await projectFor(event, id)).id, address, text),
  );
  ipcMain.handle('chats:read-image', async (event, id, chatId, messageId) => {
    const project = await projectFor(event, id);
    if (typeof chatId !== 'string' || typeof messageId !== 'string')
      throw new Error('Invalid message address.');
    const bytes = await chats.readImage(project.id, chatId, messageId);
    if (!bytes) throw new Error('Image not found.');
    return 'data:image/jpeg;base64,' + bytes.toString('base64');
  });
  ipcMain.handle('chats:note', async (event, id, address, text, passage) =>
    chats.addMessageNote(
      (await projectFor(event, id)).id,
      address,
      text,
      passage,
    ),
  );
  ipcMain.handle('chats:discuss', async (event, id, passage) =>
    chats.createDiscussion((await projectFor(event, id)).id, passage),
  );

  ipcMain.handle('chats:runtime', (event) => {
    requireAppFrame(event);
    return runtimeMode;
  });
  ipcMain.handle('chats:stop', async (event, id, jobId) => {
    if (typeof jobId !== 'string' || jobId.length > 128)
      throw new Error('Invalid job ID.');
    await chats.stop((await projectFor(event, id)).id, jobId);
  });
  ipcMain.handle(
    'chats:retry',
    (event, id, chatId, jobId, confirmRelink, settings) =>
      changeWorkspace(async () => {
        if (
          typeof chatId !== 'string' ||
          chatId.length > 128 ||
          typeof jobId !== 'string' ||
          jobId.length > 128 ||
          typeof confirmRelink !== 'boolean'
        )
          throw new Error('Invalid retry.');
        await chats.retry(
          await availableProject(event, id),
          chatId,
          jobId,
          confirmRelink,
          settings,
        );
      }),
  );
  ipcMain.handle('chats:approvals', async (event, id) =>
    chats.listApprovals((await projectFor(event, id)).id),
  );
  ipcMain.handle('chats:approval', async (event, id, approvalId, accept) => {
    if (
      typeof approvalId !== 'string' ||
      approvalId.length > 128 ||
      typeof accept !== 'boolean'
    ) {
      throw new Error('Invalid approval decision.');
    }
    chats.decideApproval((await projectFor(event, id)).id, approvalId, accept);
  });

  ipcMain.handle('projects:list', (event) => {
    requireAppFrame(event);
    return registry.list();
  });
  ipcMain.handle('projects:choose', async (event) => {
    requireAppFrame(event);
    const choice = await dialog.showOpenDialog(window, {
      title: 'Add Project',
      properties: ['openDirectory'],
    });
    const folder = choice.filePaths[0];
    return choice.canceled || !folder ? null : registry.add(folder);
  });
}

async function openWindow(): Promise<void> {
  await app.whenReady();
  const styleNonce = randomBytes(18).toString('base64');
  protocol.handle('resos', async (request) => {
    const url = new URL(request.url);
    if (url.host !== 'app' || !assets.has(url.pathname)) {
      return new Response(null, { status: 404 });
    }
    const response = await net.fetch(
      pathToFileURL(join(import.meta.dirname, '../renderer', url.pathname))
        .href,
    );
    if (url.pathname !== '/index.html' || !response.ok) return response;
    const html = (await response.text()).replaceAll(
      '__RESOS_STYLE_NONCE__',
      styleNonce,
    );
    return new Response(html, {
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  });

  session.defaultSession.setPermissionRequestHandler(
    (_contents, _permission, callback) => callback(false),
  );
  session.defaultSession.setPermissionCheckHandler(() => false);

  const window = new BrowserWindow({
    title: 'ResOS',
    width: 1050,
    height: 700,
    minWidth: 640,
    minHeight: 420,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  app.on('second-instance', () => {
    if (window.isMinimized()) window.restore();
    window.focus();
  });

  const registry = new ProjectRegistry(
    join(app.getPath('userData'), 'projects.json'),
  );
  const notebook = new NotebookStore(
    join(app.getPath('userData'), 'notebook.json'),
  );
  await notebook.recover();
  const runtimeMode = process.env.RESOS_RUNTIME === 'demo' ? 'demo' : 'codex';
  const codex = new CodexRuntime(
    runtimeMode === 'demo' ? 'codex' : await findCodex(),
    app.getVersion(),
  );
  const chats = new ChatService(
    notebook,
    runtimeMode === 'demo' ? demoRuntime : codex,
    (id) => {
      if (!window.isDestroyed()) window.webContents.send('chats:changed', id);
    },
    runtimeMode,
  );
  const bridgePort = process.env.RESOS_BRIDGE_PORT;
  if (bridgePort !== undefined) {
    const port = Number(bridgePort);
    if (!Number.isInteger(port) || port < 1 || port > 65_535)
      throw new Error('RESOS_BRIDGE_PORT must be a TCP port from 1 to 65535.');
    const tokenPath = join(app.getPath('userData'), 'bridge-token');
    let token: string;
    try {
      token = (await readStoredFile(tokenPath, 'utf8')).trim();
      if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('rotate token');
    } catch {
      token = randomBytes(32).toString('hex');
      await writeFile(tokenPath, `${token}\n`, { mode: 0o600 });
    }
    await chmod(tokenPath, 0o600);
    codex.protectActivityValue(token);
    const configuredShare = process.env.RESOS_BRIDGE_REPO_ROOT;
    const repoRoot =
      configuredShare && isAbsolute(configuredShare)
        ? await realpath(configuredShare).catch(() => undefined)
        : undefined;
    const writeRoots = (
      await Promise.all(
        (process.env.RESOS_BRIDGE_WRITE_ROOTS ?? '')
          .split(delimiter)
          .filter(isAbsolute)
          .map((root) => realpath(root).catch(() => '')),
      )
    ).filter(Boolean);
    const canWritePath = async (path: string) =>
      writeRoots.some((root) => {
        const within = relative(root, path);
        return (
          !isAbsolute(within) &&
          within !== '..' &&
          !within.startsWith('..' + sep)
        );
      }) && (await isAvailable(path));
    const bridge = new BridgeServer({
      token: {
        value: token,
        projectIds: async () =>
          new Set((await registry.list()).map((project) => project.id)),
      },
      projects: () => registry.list(),
      manageNotebook: true,
      removeProject: (id) => registry.remove(id),
      ...(repoRoot
        ? {
            addProject: (path: string) => registry.add(path, repoRoot),
            folderPicker: {
              root: repoRoot,
              addFolder: (path: string) => registry.add(path, repoRoot, false),
              canCreate: () => canWritePath(repoRoot),
            },
          }
        : {}),
      ...(writeRoots.length
        ? { canWrite: ({ root }: Project) => canWritePath(root) }
        : {}),
      chats,
      runtime: runtimeMode,
    });
    const host = process.env.RESOS_BRIDGE_HOST ?? '127.0.0.1';
    await bridge.listen(port, host);
    app.once('before-quit', () => void bridge.close());
    console.info(`ResOS Bridge v1 listening on ${host}:${port}.`);
    console.info(
      `Bearer token saved in ${tokenPath}; remove it and restart to rotate.`,
    );
  }
  app.once('before-quit', () => {
    chats.close();
    codex.close();
  });
  registerDesktopHandlers(window, registry, chats, runtimeMode);
  await window.loadURL(homeUrl);
}

if (app.requestSingleInstanceLock()) {
  app.on('window-all-closed', () => app.quit());
  void openWindow().catch((error: unknown) => {
    dialog.showErrorBox('Could not start ResOS', String(error));
    app.exit(1);
  });
} else {
  app.quit();
}
