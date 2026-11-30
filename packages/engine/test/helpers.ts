// Engine test harness on top of the storage test harness.
import { defaultRegistry } from '@mw/core';
import { tempDir, onCleanup, G1_PARAMS, G1_SEED } from '../../store-sqlite/test/helpers.ts';
import { WorldEngine, WorldView, initWorld } from '../src/index.ts';
import type { EngineOptions, InitWorldOptions } from '../src/index.ts';

export * from '../../store-sqlite/test/helpers.ts';

export const WORLD = 'w-test';
export const WORLD_CHILD = new URL('./children/world-child.ts', import.meta.url);

/** Create a G1 world in a fresh temp directory. */
export function initG1(patch: Partial<InitWorldOptions> = {}): string {
  const dir = tempDir();
  initWorld(dir, { seed: G1_SEED, params: G1_PARAMS, worldId: WORLD, lineageId: 'l-test', fault: null, ...patch });
  return dir;
}

/** Open the engine of `dir` (no fault injection unless asked) and close it when the test ends. */
export function openEngine(dir: string, options: EngineOptions = {}): WorldEngine {
  const engine = WorldEngine.open(dir, { fault: null, registry: defaultRegistry(), ...options });
  onCleanup(() => {
    engine.close();
  });
  return engine;
}

export function openView(dir: string): WorldView {
  const view = WorldView.open(dir);
  onCleanup(() => {
    view.close();
  });
  return view;
}

export const req = (principalId: string, rawBody: string | Uint8Array, worldId: string = WORLD) => ({
  worldId,
  principalId,
  rawBody,
});
