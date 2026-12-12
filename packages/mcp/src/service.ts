// `mw serve`: the gateway of one world, keeping exactly one writer (phase2-gateway §1). If nobody
// holds the world, this process becomes its writer and runs it in real time (like `mw run`, request
// port included); if a running world holds the writer lock, the gateway attaches to its request port.
import { WorldEngine, statusViaPort } from '@mw/engine';
import type { EngineOptions, Halt } from '@mw/engine';
import { EngineError } from '@mw/engine';
import { openReader } from '@mw/store-sqlite';
import type { WorldManifest } from '@mw/store-sqlite';
import { MuseGateway } from './gateway.ts';
import type { GatewayClock, GatewayLimits } from './gateway.ts';
import { serveGateway } from './http.ts';
import type { GatewayServer, ServeOptions } from './http.ts';
import { EngineLink, PortLink } from './link.ts';
import type { WorldLink } from './link.ts';
import { GatewayStore } from './store.ts';
import type { GatewayStoreOptions } from './store.ts';

export type GatewayServiceOptions = ServeOptions & {
  readonly engine?: EngineOptions;
  /** Pulse of the world when this process becomes its writer (default 1000 ms). */
  readonly intervalMs?: number;
  /** Only attach to a running world; never become the writer. */
  readonly attachOnly?: boolean;
  readonly limits?: Partial<GatewayLimits>;
  readonly clock?: GatewayClock;
  readonly store?: GatewayStoreOptions;
  /** Called once if this process is the writer and its runner halts by itself. */
  readonly onHalt?: (halt: Halt) => void;
};

export type GatewayService = {
  readonly mode: 'writer' | 'attached';
  readonly url: string;
  readonly worldId: string;
  readonly gateway: MuseGateway;
  readonly engine: WorldEngine | null;
  readonly server: GatewayServer;
  close(): Promise<void>;
};

function manifestOf(dir: string, options: EngineOptions): WorldManifest {
  const reader = openReader(dir, options.driver === undefined ? {} : { driver: options.driver });
  try {
    return reader.readManifest();
  } finally {
    reader.close();
  }
}

/**
 * Start the gateway of the world in `dir`. Throws EngineError: BUSY (WRITER_LOCKED) when another
 * process holds the world but no request port answers (nothing to attach to yet), NOT_AVAILABLE
 * without a world, INVALID_DECLARATION for a g1 world.
 */
export async function startGatewayService(dir: string, options: GatewayServiceOptions = {}): Promise<GatewayService> {
  const engineOptions = options.engine ?? {};
  let engine: WorldEngine | null = null;
  let link: WorldLink;
  if (options.attachOnly !== true) {
    try {
      engine = WorldEngine.open(dir, engineOptions);
    } catch (e) {
      if (!(e instanceof EngineError && e.reason === 'WRITER_LOCKED')) throw e;
    }
  }
  if (engine !== null) {
    try {
      link = new EngineLink(engine);
      await engine.run({ intervalMs: options.intervalMs ?? 1000, ...(options.onHalt === undefined ? {} : { onHalt: options.onHalt }) });
    } catch (e) {
      engine.close();
      if (e instanceof TypeError) throw new EngineError('INVALID_DECLARATION', 'NOT_G2', e.message, e);
      throw e;
    }
  } else {
    const manifest = manifestOf(dir, engineOptions);
    const status = await statusViaPort(dir, manifest.worldId, { timeoutMs: 2000 });
    if (status.code !== 'OK') throw new EngineError('BUSY', 'WRITER_LOCKED', 'the world is held by another process that does not answer on its request port');
    try {
      link = new PortLink(dir, manifest.worldId, manifest.params);
    } catch (e) {
      throw new EngineError('INVALID_DECLARATION', 'NOT_G2', e instanceof Error ? e.message : String(e), e);
    }
  }
  let store: GatewayStore;
  try {
    store = GatewayStore.open(dir, link.worldId, options.store ?? {});
  } catch (e) {
    engine?.close();
    throw e;
  }
  const gateway = new MuseGateway({
    link,
    store,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  });
  let server: GatewayServer;
  try {
    server = await serveGateway(gateway, options);
  } catch (e) {
    store.close();
    engine?.close();
    throw new EngineError('UNAVAILABLE', 'HTTP', `cannot listen: ${e instanceof Error ? e.message : String(e)}`, e);
  }
  let closed = false;
  return {
    mode: link.mode,
    url: server.url,
    worldId: link.worldId,
    gateway,
    engine,
    server,
    close: async () => {
      if (closed) return;
      closed = true;
      await server.close();
      gateway.close();
      store.close();
      engine?.close();
    },
  };
}
