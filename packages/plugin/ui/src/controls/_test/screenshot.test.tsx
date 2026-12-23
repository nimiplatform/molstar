/**
 * Copyright (c) 2026 mol* contributors, licensed under MIT, See LICENSE file for more info.
 *
 * @author snowzane <eric.3126@gmail.com>
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Subject } from 'rxjs';
import { expect, it, vi } from 'vitest';
import type { PluginContext } from '@molstar/plugin/context';
import { ScreenshotPreview } from '../screenshot.js';

it('runs a single initial screenshot preview and keeps redraws requested during a slow read', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const didDraw = new Subject<void>();
  let finish!: () => void;
  const runTask = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
  const plugin = {
    helpers: {},
    canvas3d: { didDraw },
    events: { canvas3d: {} },
    state: { data: { behaviors: {} } },
    runTask,
  } as unknown as PluginContext;
  const root = createRoot(document.createElement('div'));
  try {
    act(() => root.render(<ScreenshotPreview plugin={plugin} />));
    expect(runTask).toHaveBeenCalledTimes(1);
    didDraw.next();
    didDraw.next();
    await vi.advanceTimersByTimeAsync(500);
    expect(runTask).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(500);
    expect(runTask).toHaveBeenCalledTimes(2);
    finish();
  } finally {
    act(() => root.unmount());
  }
});
