/**
 * Copyright (c) 2026 mol* contributors, licensed under MIT, See LICENSE file for more info.
 *
 * @author snowzane <eric.3126@gmail.com>
 */

// @vitest-environment jsdom

import { afterEach, expect, it, vi } from 'vitest';
import { RuntimeContext } from '@molstar/core/task';
import { DefaultCanvas3DParams } from '@molstar/graphics/canvas3d/canvas3d';
import type { PluginContext } from '@molstar/plugin/context';
import { ViewportScreenshotHelper } from '../util/viewport-screenshot.js';

const ctx = RuntimeContext.Synchronous;

afterEach(() => {
  vi.restoreAllMocks();
});

function setup() {
  const getImageData = vi.fn(async (_ctx: RuntimeContext, width: number, height: number) => ({ width, height }));
  const plugin = {
    lightMode: 'natural',
    events: { canvas3d: {} },
    canvas3d: {
      props: DefaultCanvas3DParams,
      graphics: {
        capabilities: { floatRenderTarget: false },
        resources: { limits: { maxRenderbufferSize: 4096, maxTextureSize: 4096 } },
        getDrawingBufferSize: () => ({ width: 810, height: 730 }),
      },
      getImagePass: () => ({ setProps: () => {}, getImageData }),
    },
  };
  const putImageData = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    putImageData,
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png');
  const helper = new ViewportScreenshotHelper(plugin as unknown as PluginContext);
  helper.toggleAutocrop();
  return { helper, getImageData, putImageData };
}

it('serializes state and panel reads and keeps each result at the requested size', async () => {
  const { helper, getImageData, putImageData } = setup();
  const state = helper.getPreview(ctx, 512);
  const panel = helper.getPreview(ctx);
  expect(helper.isPreviewing).toBe(true);
  expect(getImageData).toHaveBeenCalledTimes(1);
  const [first, second] = await Promise.all([state, panel]);
  expect(helper.isPreviewing).toBe(false);
  expect(getImageData.mock.calls.map(([, w, h]) => [w, h])).toEqual([
    [512, 461],
    [320, 288],
  ]);
  expect([first!.canvas.width, first!.canvas.height]).toEqual([512, 461]);
  expect([second!.canvas.width, second!.canvas.height]).toEqual([320, 288]);
  expect(putImageData).toHaveBeenCalledTimes(2);
  helper.dispose();
});

it('reports the original failure and lets the next preview run', async () => {
  const { helper, getImageData } = setup();
  const failure = new Error('read failed');
  getImageData.mockRejectedValueOnce(failure);
  const panel = helper.getPreview(ctx);
  const state = helper.getPreview(ctx, 512);
  await expect(panel).rejects.toBe(failure);
  await expect(state).resolves.toMatchObject({ width: 512, height: 461 });
  expect(helper.isPreviewing).toBe(false);
  helper.dispose();
});

it('drops outstanding results and queued reads on disposal', async () => {
  const { helper, getImageData, putImageData } = setup();
  const state = helper.getPreview(ctx, 512);
  const panel = helper.getPreview(ctx);
  helper.dispose();
  expect(await Promise.all([state, panel, helper.getPreview(ctx)])).toEqual([undefined, undefined, undefined]);
  expect(getImageData).toHaveBeenCalledTimes(1);
  expect(putImageData).not.toHaveBeenCalled();
});
