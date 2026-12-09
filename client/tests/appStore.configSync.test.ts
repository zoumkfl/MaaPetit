import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  saved: [] as Array<{ dataPath: string; config: Record<string, unknown>; projectName: string }>,
  saveImpl: null as null | ((dataPath: string, config: Record<string, unknown>, projectName: string) => Promise<boolean>),
  credentialEvents: [] as string[],
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => undefined),
}));

vi.mock('@/services/appearanceStorage', async () => {
  return await import('../src/services/appearanceStorage');
});

vi.mock('@/services/configService', () => ({
  saveConfig: async (dataPath: string, config: Record<string, unknown>, projectName: string) => {
    if (h.saveImpl) {
      return await h.saveImpl(dataPath, config, projectName);
    }
    h.saved.push({ dataPath, config, projectName });
    return true;
  },
}));

vi.mock('@/services/credentialService', () => ({
  setCredential: vi.fn(async () => {
    h.credentialEvents.push('setCredential');
    return {
      storage: 'os',
      available: true,
      cdkConfigured: true,
      cdkLast4: '1234',
      githubPatConfigured: false,
      credentialVersion: 3,
      legacyPending: false,
    };
  }),
  deleteCredential: vi.fn(),
  getCredentialStatus: vi.fn(),
}));

import { loadWebUILayout } from '../src/services/appearanceStorage';
import {
  flushPendingConfig,
  flushSaveConfigAsync,
  hasPendingConfigSave,
  useAppStore,
} from '@/stores/appStore';
import type { MxuConfig } from '@/types/config';
import type { ProjectInterface } from '@/types/interface';

const initialState = useAppStore.getState();

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
  };
}

const TEST_INTERFACE: ProjectInterface = {
  name: 'MaaPetit',
  version: '0.2.2',
  controller: [{ name: 'win32_ctrl', type: 'Win32' }],
  resource: [{ name: 'default_res', path: 'resource' }],
  task: [
    { name: 'daily_reward', entry: 'DailyReward' },
    { name: 'fishing_coastal', entry: 'CoastalFishing' },
  ],
  option: {},
};

function makeConfig(overrides: Partial<MxuConfig> = {}): MxuConfig {
  return {
    version: '1.0',
    instances: [
      {
        id: 'tab-1',
        name: '日常领奖',
        controllerName: 'win32_ctrl',
        resourceName: 'default_res',
        tasks: [
          {
            id: 'task-1',
            taskName: 'daily_reward',
            enabled: true,
            optionValues: {},
            expanded: true,
          },
        ],
      },
      {
        id: 'tab-2',
        name: '海岸巡逻自动钓鱼',
        controllerName: 'win32_ctrl',
        resourceName: 'default_res',
        tasks: [
          {
            id: 'task-2',
            taskName: 'fishing_coastal',
            enabled: true,
            optionValues: {},
            expanded: false,
          },
        ],
      },
    ],
    settings: {
      theme: 'dark',
      language: 'zh-CN',
    },
    globalOptionValues: {},
    recentlyClosed: [],
    interfaceTaskSnapshot: ['daily_reward', 'fishing_coastal'],
    newTaskNames: [],
    lastActiveInstanceId: 'tab-1',
    presetInitialized: true,
    ...overrides,
  };
}

function setTauriEnv(isDesktop: boolean): void {
  const win = (globalThis as Record<string, unknown>).window as Record<string, unknown>;
  if (isDesktop) {
    win.__TAURI__ = {};
  } else {
    delete win.__TAURI__;
  }
}

describe('multi-client config sync stability (WebUI + Desktop)', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

  beforeEach(() => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: storage,
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { localStorage: storage },
    });

    useAppStore.setState(initialState, true);
    h.saved.length = 0;
    h.saveImpl = null;
    h.credentialEvents.length = 0;

    useAppStore.setState({
      projectInterface: TEST_INTERFACE,
      dataPath: 'D:/MaaPetit',
      basePath: 'D:/MaaPetit',
    });
  });

  afterEach(() => {
    useAppStore.setState(initialState, true);
    vi.useRealTimers();
    if (originalWindow) {
      Object.defineProperty(globalThis, 'window', originalWindow);
    } else {
      delete (globalThis as Record<string, unknown>).window;
    }
    if (originalLocalStorage) {
      Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
    } else {
      delete (globalThis as Record<string, unknown>).localStorage;
    }
  });

  it('does not echo saveConfig when applying external config-changed via importConfig', async () => {
    setTauriEnv(false);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setConfigPersistenceReady(true);

    await vi.advanceTimersByTimeAsync(1000);
    expect(h.saved).toHaveLength(0);

    // Simulate receiving config-changed from Desktop Client with updated task enabled state
    const remoteUpdate = makeConfig({
      instances: [
        {
          id: 'tab-1',
          name: '日常领奖',
          controllerName: 'win32_ctrl',
          resourceName: 'default_res',
          tasks: [
            {
              id: 'task-1',
              taskName: 'daily_reward',
              enabled: false,
              optionValues: {},
              expanded: true,
            },
          ],
        },
        makeConfig().instances[1],
      ],
    });
    useAppStore.getState().importConfig(remoteUpdate, { preserveLocalState: true });

    await vi.advanceTimersByTimeAsync(1500);
    expect(h.saved).toHaveLength(0);
    expect(useAppStore.getState().instances[0].selectedTasks[0].enabled).toBe(false);
  });

  it('skips saveConfig when only runtime-only isRunning changes via restoreBackendStates', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setConfigPersistenceReady(true);

    useAppStore.getState().restoreBackendStates({
      instances: {
        'tab-1': {
          connected: true,
          resourceLoaded: true,
          taskerInited: true,
          isRunning: true,
          taskRunState: {
            statuses: { 'task-1': 'running' },
            mappings: { '101': 'task-1' },
            pendingTaskIds: [101],
            currentTaskIndex: 0,
            overallStatus: null,
          },
        },
      },
      cachedAdbDevices: [],
      cachedWin32Windows: [],
      cachedWlrootsSockets: [],
      cachedGamescopeInstances: [],
    });

    expect(useAppStore.getState().instances[0].isRunning).toBe(true);
    expect(hasPendingConfigSave()).toBe(false);

    await vi.advanceTimersByTimeAsync(1000);
    expect(h.saved).toHaveLength(0);
  });

  it('preserves local active tab, open AddTaskPanel, and runOnce during external config sync', () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setConfigPersistenceReady(true);

    // User switches to tab-2, opens "+ 添加任务", and marks task-2 as runOnce
    useAppStore.getState().setActiveInstance('tab-2');
    useAppStore.getState().setShowAddTaskPanel(true);
    useAppStore.getState().setTaskRunOnce('tab-2', 'task-2', true);

    // External config arrives still pointing lastActiveInstanceId to tab-1
    const remoteConfig = makeConfig({
      lastActiveInstanceId: 'tab-1',
    });
    remoteConfig.instances[0].name = '日常领奖（远端改名）';

    useAppStore.getState().importConfig(remoteConfig, { preserveLocalState: true });

    const afterSync = useAppStore.getState();
    expect(afterSync.activeInstanceId).toBe('tab-2');
    expect(afterSync.showAddTaskPanel).toBe(true);
    expect(afterSync.instances[0].name).toBe('日常领奖（远端改名）');
    expect(afterSync.instances[1].selectedTasks[0].runOnce).toBe(true);

    // If the currently viewed tab-2 is deleted remotely, gracefully fall back to remaining tab
    const remoteDeletedTab2 = makeConfig({
      instances: [remoteConfig.instances[0]],
      lastActiveInstanceId: 'tab-1',
    });
    useAppStore.getState().importConfig(remoteDeletedTab2, { preserveLocalState: true });
    expect(useAppStore.getState().activeInstanceId).toBe('tab-1');
  });

  it('isolates WebUI tab switching into localStorage without triggering backend config saves', async () => {
    setTauriEnv(false);
    useAppStore.getState().importConfig(makeConfig({ lastActiveInstanceId: 'tab-1' }));
    useAppStore.getState().setConfigPersistenceReady(true);

    // Clicking tab-2 on WebUI stores preference locally and does NOT trigger saveConfig
    useAppStore.getState().setActiveInstance('tab-2');
    expect(useAppStore.getState().activeInstanceId).toBe('tab-2');
    expect(loadWebUILayout()?.lastActiveInstanceId).toBe('tab-2');

    await vi.advanceTimersByTimeAsync(1000);
    expect(h.saved).toHaveLength(0);

    // When WebUI makes a real task edit, backend's lastActiveInstanceId ('tab-1') is preserved
    useAppStore.getState().toggleTaskEnabled('tab-2', 'task-2');
    expect(hasPendingConfigSave()).toBe(true);

    await vi.advanceTimersByTimeAsync(600);
    expect(h.saved).toHaveLength(1);
    expect(h.saved[0].config.lastActiveInstanceId).toBe('tab-1');

    // Simulating WebUI page reload (cold-start importConfig without preserveLocalState) restores WebUI's own tab-2
    useAppStore.setState({ configPersistenceReady: false, activeInstanceId: null, instances: [] });
    useAppStore.getState().importConfig(makeConfig({ lastActiveInstanceId: 'tab-1' }));
    expect(useAppStore.getState().activeInstanceId).toBe('tab-2');
  });

  it('persists Desktop tab switching and flushes pending edits only when dirty on unload', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig({ lastActiveInstanceId: 'tab-1' }));
    useAppStore.getState().setConfigPersistenceReady(true);

    // Clean state: flushPendingConfig returns null so beforeunload will not overwrite remote edits
    expect(hasPendingConfigSave()).toBe(false);
    expect(flushPendingConfig()).toBeNull();

    // Desktop switches to tab-2 -> schedules dirty save
    useAppStore.getState().setActiveInstance('tab-2');
    expect(hasPendingConfigSave()).toBe(true);

    // Flushing before the 500ms timer fires returns the dirty snapshot once and cancels the timer
    const flushed = flushPendingConfig();
    expect(flushed).not.toBeNull();
    expect(flushed?.lastActiveInstanceId).toBe('tab-2');
    expect(hasPendingConfigSave()).toBe(false);

    await vi.advanceTimersByTimeAsync(1000);
    expect(h.saved).toHaveLength(0);
  });

  it('waits for an in-flight debounced save inside flushSaveConfigAsync and serializes concurrent edits', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig({ lastActiveInstanceId: 'tab-1' }));
    useAppStore.getState().setConfigPersistenceReady(true);

    let inFlight = 0;
    let maxConcurrent = 0;
    const resolvers: Array<() => void> = [];
    h.saveImpl = async (dataPath, config, projectName) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
      h.saved.push({ dataPath, config, projectName });
      inFlight -= 1;
      return true;
    };

    // Mutation A triggers debounced save; advance 500ms so save A is now in-flight.
    useAppStore.getState().setWebServerPort(12705);
    await vi.advanceTimersByTimeAsync(500);
    expect(resolvers).toHaveLength(1);
    expect(hasPendingConfigSave()).toBe(true);

    // While save A is still in-flight, mutate to B and call flushSaveConfigAsync (e.g. before restart).
    useAppStore.getState().setWebServerPort(12709);
    let flushDone = false;
    const flushPromise = flushSaveConfigAsync().then(() => {
      flushDone = true;
    });

    await Promise.resolve();
    expect(flushDone).toBe(false);
    // Must not start save B until save A finishes.
    expect(resolvers).toHaveLength(1);

    // Complete save A -> save B should now start automatically.
    resolvers.shift()!();
    await vi.waitFor(() => {
      expect(resolvers).toHaveLength(1);
    });
    expect(flushDone).toBe(false);

    // Complete save B -> flushSaveConfigAsync now resolves with both writes serialized in order.
    resolvers.shift()!();
    await flushPromise;
    expect(flushDone).toBe(true);
    expect(maxConcurrent).toBe(1);
    expect(h.saved.map((item) => (item.config.settings as { webServerPort?: number }).webServerPort)).toEqual([
      12705,
      12709,
    ]);
  });

  it('waits for an in-flight debounced save before persisting a credential update', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig({ lastActiveInstanceId: 'tab-1' }));
    useAppStore.getState().setConfigPersistenceReady(true);

    let releaseSave: (() => void) | null = null;
    h.saveImpl = async (dataPath, config, projectName) => {
      await new Promise<void>((resolve) => {
        releaseSave = resolve;
      });
      h.credentialEvents.push('saveConfigDone');
      h.saved.push({ dataPath, config, projectName });
      return true;
    };

    useAppStore.getState().setWebServerPort(12711);
    await vi.advanceTimersByTimeAsync(500);
    expect(releaseSave).not.toBeNull();

    const credPromise = useAppStore.getState().saveMirrorChyanCdk('TEST_CDK_1234');
    await Promise.resolve();
    expect(h.credentialEvents).toEqual([]);

    releaseSave!();
    await credPromise;
    expect(h.credentialEvents).toEqual(['saveConfigDone', 'setCredential']);
  });
});
