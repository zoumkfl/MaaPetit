import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeWorkbenchDom, type WorkbenchElement } from './stubs/workbenchDom';

const hoisted = vi.hoisted(() => ({
  getAllLogsFromBackend: vi.fn(async () => ({})),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('@/hooks/useIsMobile', () => ({
  useIsMobile: () => false,
}));

vi.mock('@/utils/paths', () => ({
  isTauri: () => false,
}));

vi.mock('@/utils/logStdout', () => ({
  getAllLogsFromBackend: hoisted.getAllLogsFromBackend,
  logToStdout: vi.fn(),
  pushLogToBackend: vi.fn(),
}));

vi.mock('@/utils/useExportLogs', () => ({
  useExportLogs: () => ({
    exportModal: { show: false, status: 'idle', zipPath: '', error: '' },
    handleExportLogs: vi.fn(),
    closeExportModal: vi.fn(),
    openExportedFile: vi.fn(),
  }),
}));

vi.mock('@/components/settings/ExportLogsModal', () => ({
  ExportLogsModal: () => null,
}));

vi.mock('@/services/configService', () => ({
  saveConfig: vi.fn(async () => true),
}));

import { LogsPanel } from '@/components/LogsPanel';
import { useAppStore } from '@/stores/appStore';
import type { LogEntry } from '@/stores/types';

const initialState = useAppStore.getState();

function makeLogEntries(count: number, offset = 0): LogEntry[] {
  const baseMs = Date.parse('2026-12-09T00:00:00.000Z');
  return Array.from({ length: count }, (_, idx) => {
    const num = offset + idx;
    return {
      id: `log-${num}`,
      timestamp: new Date(baseMs + num * 1000),
      type: 'info',
      message: `entry-${num}`,
    };
  });
}

describe('LogsPanel tail auto-scroll and expanded limit preservation', () => {
  let dom: ReturnType<typeof makeWorkbenchDom>;
  let root: Root;

  beforeEach(async () => {
    dom = makeWorkbenchDom();
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('window', dom.document.defaultView);
    vi.stubGlobal('requestAnimationFrame', dom.scheduleFrame);
    vi.stubGlobal('cancelAnimationFrame', dom.cancelFrame);
    hoisted.getAllLogsFromBackend.mockResolvedValue({});
    useAppStore.setState(initialState, true);

    const container = dom.document.body.appendChild(dom.document.createElement('div'));
    const { createRoot } = await import('react-dom/client');
    root = createRoot(container as unknown as HTMLElement);
  });

  afterEach(async () => {
    await React.act(async () => root.unmount());
    useAppStore.setState(initialState, true);
    vi.unstubAllGlobals();
  });

  function findScrollContainer(): WorkbenchElement & {
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
  } {
    const el = dom.document.body
      .elements('div')
      .find((node) => node.className.includes('overflow-y-auto'));
    if (!el) throw new Error('scroll container not found');
    return el as WorkbenchElement & {
      scrollTop: number;
      scrollHeight: number;
      clientHeight: number;
    };
  }

  it('continues auto-scrolling to bottom after ring buffer reaches maxLogsPerInstance', async () => {
    const initial500 = makeLogEntries(500, 0);
    useAppStore.setState({
      activeInstanceId: 'inst-1',
      maxLogsPerInstance: 500,
      instanceLogs: { 'inst-1': initial500 },
    });

    await React.act(async () => {
      root.render(React.createElement(LogsPanel, { instanceId: 'inst-1' }));
    });

    const scrollEl = findScrollContainer();
    scrollEl.clientHeight = 300;
    scrollEl.scrollHeight = 1000;
    scrollEl.scrollTop = 1000;

    // Append a 501st log while evicting the oldest so logs.length stays 500.
    scrollEl.scrollHeight = 1280;
    await React.act(async () => {
      useAppStore.getState().addLog('inst-1', { type: 'info', message: 'multiline-new-log' });
    });

    expect(useAppStore.getState().instanceLogs['inst-1']).toHaveLength(500);
    expect(scrollEl.scrollTop).toBe(1280);
  });

  it('preserves user maxLogsPerInstance > 2000 and avoids truncating logs when clicking Show More', async () => {
    const logs2500 = makeLogEntries(2500, 0);
    useAppStore.setState({
      activeInstanceId: 'inst-1',
      maxLogsPerInstance: 5000,
      instanceLogs: { 'inst-1': logs2500 },
    });

    await React.act(async () => {
      root.render(React.createElement(LogsPanel, { instanceId: 'inst-1' }));
    });

    const scrollEl = findScrollContainer();
    scrollEl.clientHeight = 300;
    scrollEl.scrollHeight = 5000;
    scrollEl.scrollTop = 0;

    // Trigger onScroll at top so "logs.showMoreLogs" button mounts.
    await React.act(async () => {
      scrollEl.dispatchEvent({
        type: 'scroll',
        target: scrollEl,
        defaultPrevented: false,
        propagationStopped: false,
        button: 0,
        key: '',
        preventDefault() {},
        stopPropagation() {},
      } as never);
    });

    const showMoreBtn = dom.document.body
      .elements('button')
      .find((btn) => btn.textContent.trim() === 'logs.showMoreLogs');
    expect(showMoreBtn).toBeDefined();

    await React.act(async () => {
      showMoreBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useAppStore.getState().maxLogsPerInstance).toBe(5000);
    expect(useAppStore.getState().instanceLogs['inst-1']).toHaveLength(2500);
  });
});
