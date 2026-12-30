// @vitest-environment node
/**
 * A package built with NIMBALYST_DISABLE_AUTO_UPDATE=1 (a fork or a local build)
 * must never take an official release: autoDownload plus install-on-quit would
 * silently replace it with upstream on the next quit.
 */
import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  process.env.NIMBALYST_DISABLE_AUTO_UPDATE = '1';
  return {
    handlers: new Map<string, (...args: unknown[]) => unknown>(),
    send: vi.fn(),
    sendEvent: vi.fn(),
    subscribe: vi.fn(),
    stopAllBackendTerminals: vi.fn(async () => undefined),
    updater: {
      autoDownload: true,
      autoInstallOnAppQuit: true,
      on: vi.fn(),
      setFeedURL: vi.fn(),
      checkForUpdates: vi.fn(),
      checkForUpdatesAndNotify: vi.fn(),
      downloadUpdate: vi.fn(),
      quitAndInstall: vi.fn(),
    } as Record<string, any>,
  };
});

vi.mock('electron-updater', () => ({ autoUpdater: mocks.updater }));
vi.mock('electron', () => {
  const win = { isDestroyed: () => false, webContents: { getURL: () => 'app://index.html', send: mocks.send } };
  return {
    app: {
      isPackaged: true,
      getName: () => 'nimbalyst',
      getPath: () => '/nonexistent-user-data',
      getVersion: () => '1.0.0',
      on: vi.fn(),
      removeAllListeners: vi.fn(),
    },
    BrowserWindow: { getFocusedWindow: () => win, getAllWindows: () => [win] },
    dialog: {},
  };
});
vi.mock('electron-log/main', () => ({ default: { transports: { file: {} }, info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../extensions/backendTerminals', () => ({ stopAllBackendTerminals: mocks.stopAllBackendTerminals }));
vi.mock('../../utils/store', () => ({ getReleaseChannel: () => 'stable', store: { get: vi.fn(), set: vi.fn(), delete: vi.fn() } }));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (name: string, fn: (...args: unknown[]) => unknown) => mocks.handlers.set(name, fn),
  safeOn: (name: string, fn: (...args: unknown[]) => unknown) => mocks.handlers.set(name, fn),
}));
vi.mock('../analytics/AnalyticsService', () => ({ AnalyticsService: { getInstance: () => ({ sendEvent: mocks.sendEvent, destroy: vi.fn(async () => undefined) }) } }));
vi.mock('../../ipc/SessionStateHandlers', () => ({ hasActiveStreamingSessions: vi.fn() }));
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({ getSessionStateManager: () => ({ subscribe: mocks.subscribe }) }));
vi.mock('../../database/initialize', () => ({ getDatabase: vi.fn() }));
vi.mock('../../index', () => ({ setRestarting: vi.fn() }));
vi.mock('../../session/SessionState', () => ({ saveSessionState: vi.fn(async () => undefined) }));
vi.mock('../electronUpdaterPatch', () => ({ installAtomFeedFilter: vi.fn() }));

import { AutoUpdaterService, autoUpdaterService } from '../autoUpdater';

const realPlatform = process.platform;
const realResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath');

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
  if (realResourcesPath) Object.defineProperty(process, 'resourcesPath', realResourcesPath);
  else Reflect.deleteProperty(process, 'resourcesPath');
});

it.each([
  ['this platform', () => autoUpdaterService],
  // Without app-update.yml a Windows build normally still checks the feed
  ['Windows without an installer configuration', () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    Object.defineProperty(process, 'resourcesPath', { value: '/missing-update-resources', configurable: true });
    mocks.updater.autoDownload = true;
    mocks.updater.autoInstallOnAppQuit = true;
    return new AutoUpdaterService();
  }],
])('never checks, downloads or installs, and says so when asked to check, on %s', async (_label, launch) => {
  vi.clearAllMocks();
  const service = launch();
  // The toast's download handler skips the download itself under NODE_ENV=test
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('PLAYWRIGHT', '');
  vi.useFakeTimers();

  expect(mocks.updater.autoDownload).toBe(false);
  expect(mocks.updater.autoInstallOnAppQuit).toBe(false);

  service.startAutoUpdateCheck(60);
  await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
  await service.checkForUpdates();
  await service.checkForUpdatesWithUI();
  expect(await mocks.handlers.get('check-for-updates')!()).toBeNull();
  expect(await mocks.handlers.get('download-update')!()).toEqual({ success: false });
  // The install steps run from setImmediate, so let them start before asserting they did not
  vi.useRealTimers();
  for (const request of ['update-toast:download', 'update-toast:install', 'update-toast:install-when-idle', 'quit-and-install']) {
    await mocks.handlers.get(request)!();
  }
  await new Promise((resolve) => setImmediate(resolve));

  expect(mocks.updater.checkForUpdates).not.toHaveBeenCalled();
  expect(mocks.updater.checkForUpdatesAndNotify).not.toHaveBeenCalled();
  expect(mocks.updater.downloadUpdate).not.toHaveBeenCalled();
  expect(mocks.sendEvent).not.toHaveBeenCalled();
  expect(mocks.subscribe).not.toHaveBeenCalled();
  expect(mocks.stopAllBackendTerminals).not.toHaveBeenCalled();
  expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();
  expect(mocks.send).toHaveBeenCalledWith('update-toast:error', { message: 'Updates are turned off in this build' });
});
