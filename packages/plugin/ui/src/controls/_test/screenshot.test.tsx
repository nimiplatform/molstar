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
import type { Task } from '@molstar/core/task';
import type { PluginContext } from '@molstar/plugin/context';
import { ScreenshotPreview } from '../screenshot.js';

it.each(['redraw', 'reopen'])('waits for a pending screenshot preview on %s', async (action) => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const didDraw = new Subject<void>();
  const getPreview = vi.fn();
  const viewportScreenshot = { behaviors: {}, getPreview, isPreviewing: false };
  const plugin = {
    helpers: { viewportScreenshot },
    canvas3d: { didDraw },
    events: { canvas3d: {} },
    state: { data: { behaviors: {} } },
    runTask: (task: Task<void>) => task.run(),
  } as unknown as PluginContext;
  const root = createRoot(document.createElement('div'));
  try {
    act(() => root.render(<ScreenshotPreview plugin={plugin} />));
    expect(getPreview).toHaveBeenCalledTimes(1);
    viewportScreenshot.isPreviewing = true;
    if (action === 'reopen') {
      act(() => root.render(null));
      act(() => root.render(<ScreenshotPreview plugin={plugin} />));
    } else {
      didDraw.next();
      didDraw.next();
    }
    await vi.advanceTimersByTimeAsync(500);
    expect(getPreview).toHaveBeenCalledTimes(1);
    viewportScreenshot.isPreviewing = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(getPreview).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
  }
});
