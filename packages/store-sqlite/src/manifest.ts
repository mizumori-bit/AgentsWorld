// World manifest `world-manifest-v1` (architecture §4.3). Outside the hash domain.
import { canonicalize, isHex64, isId, isIntString, parseStrict } from '@mw/canon';
import { CANON_VERSION, G2_PARAMS_SCHEMA, GENERATORS, PARAMS_SCHEMA, RNG_VERSION, genOfParams, generatorOf, validateWorldParams } from '@mw/core';
import type { WorldParams } from '@mw/core';
import { StoreError, messageOf } from './errors.ts';

export const MANIFEST_SCHEMA = 'world-manifest-v1';
export const ENGINE_ABI = '1';
/** The archive format written (architecture §4.4); arch-v1.1 is still read. */
export const ARCHIVE_FORMAT = 'arch-v1.2';

export type WorldSeason = {
  readonly basis: 'utc';
  /** UTC instant `YYYY-MM-DDTHH:MM:SS[.mmm]Z`, or null. */
  readonly startsAt: string | null;
  readonly endsAt: string | null;
};

export type WorldManifest = {
  readonly schema: typeof MANIFEST_SCHEMA;
  readonly worldId: string;
  readonly lineageId: string;
  readonly generation: string;
  readonly kind: string;
  /** Reference to the parent generation; opaque in Phase 0 (null for a first generation). */
  readonly parent: null | { readonly [field: string]: unknown };
  readonly season: WorldSeason;
  readonly seed: string;
  /** Parameters of the world's generator (g1-params-v2, or the current g2-params-*). */
  readonly params: WorldParams;
  readonly gen: string;
  /** Rules digest at genesis. The digest currently in force is head.rules. */
  readonly rules: string;
  readonly canon: string;
  readonly rng: string;
  readonly engineAbi: string;
  readonly archiveFormat: string;
  readonly genesisHash: string;
};

const FIELDS = [
  'schema',
  'worldId',
  'lineageId',
  'generation',
  'kind',
  'parent',
  'season',
  'seed',
  'params',
  'gen',
  'rules',
  'canon',
  'rng',
  'engineAbi',
  'archiveFormat',
  'genesisHash',
];
const SEASON_FIELDS = ['basis', 'startsAt', 'endsAt'];

/** The Parameters schemas of the generators this build implements. */
const PARAMS_SCHEMAS: readonly string[] = [PARAMS_SCHEMA, G2_PARAMS_SCHEMA];

const INSTANT_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{3})?Z$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasExactKeys(o: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(o, k));
}

/**
 * Milliseconds since the Unix epoch of a manifest instant, or null when the
 * text is not a valid `YYYY-MM-DDTHH:MM:SS[.mmm]Z` instant.
 */
export function parseInstant(text: unknown): number | null {
  if (typeof text !== 'string' || !INSTANT_RE.test(text)) return null;
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) return null;
  // Date.parse normalizes out-of-range fields such as Feb 30; require a round trip
  const iso = new Date(ms).toISOString();
  const normalized = text.length === 20 ? iso.replace('.000Z', 'Z') : iso;
  return normalized === text ? ms : null;
}

/**
 * Validate a world-manifest-v1 value. Every field is required. Throws StoreError(INVALID_MANIFEST),
 * or StoreError(UNSUPPORTED_WORLD) for a world made under another implementation profile.
 */
export function validateManifest(v: unknown): WorldManifest {
  const bad = (msg: string): never => {
    throw new StoreError('INVALID_MANIFEST', `${MANIFEST_SCHEMA}: ${msg}`);
  };
  if (!isRecord(v)) return bad('not an object');
  if (!hasExactKeys(v, FIELDS)) return bad('unknown or missing field');
  if (v['schema'] !== MANIFEST_SCHEMA) return bad(`schema must be "${MANIFEST_SCHEMA}"`);
  // A world of another implementation profile (profile v2 §13.3: v1 worlds and archives) is not
  // malformed, it is a version this build does not implement: UNSUPPORTED_VERSION, never CORRUPT_HISTORY.
  // The same applies to a generator version this build no longer implements (e.g. an earlier g2).
  const params = v['params'];
  const paramsSchema = isRecord(params) ? params['schema'] : undefined;
  if (typeof paramsSchema === 'string' && !PARAMS_SCHEMAS.includes(paramsSchema)) {
    throw new StoreError('UNSUPPORTED_WORLD', `${MANIFEST_SCHEMA}: the world was made with Parameters ${paramsSchema}; this build implements ${PARAMS_SCHEMAS.join(', ')}`);
  }
  if (isHex64(v['gen']) && generatorOf(v['gen']) === undefined) {
    throw new StoreError(
      'UNSUPPORTED_WORLD',
      `${MANIFEST_SCHEMA}: the world was made by generator digest ${v['gen']}; this build implements ${GENERATORS.map((g) => `${g.name} (${g.digest})`).join(', ')}`,
    );
  }
  if (!isId(v['worldId'])) return bad('worldId must be an Id');
  if (!isId(v['lineageId'])) return bad('lineageId must be an Id');
  if (!isIntString(v['generation']) || v['generation'] === '0') return bad('generation must be an IntString >= 1');
  if (!isId(v['kind'])) return bad('kind must be an Id');
  if (v['parent'] !== null && !isRecord(v['parent'])) return bad('parent must be null or an object');
  const season = v['season'];
  if (!isRecord(season) || !hasExactKeys(season, SEASON_FIELDS)) return bad('season must have basis, startsAt, endsAt');
  if (season['basis'] !== 'utc') return bad('season.basis must be "utc"');
  for (const f of ['startsAt', 'endsAt'] as const) {
    if (season[f] !== null && parseInstant(season[f]) === null) {
      return bad(`season.${f} must be null or a UTC instant YYYY-MM-DDTHH:MM:SS[.mmm]Z`);
    }
  }
  if (!isHex64(v['seed'])) return bad('seed must be a Hex64');
  let checked: WorldParams;
  try {
    checked = validateWorldParams(v['params']);
  } catch (e) {
    return bad(`params: ${messageOf(e)}`);
  }
  if (!isHex64(v['gen'])) return bad('gen must be a Hex64');
  if (genOfParams(checked) !== v['gen']) return bad('gen is not the generator of the Parameters');
  if (!isHex64(v['rules'])) return bad('rules must be a Hex64');
  if (v['canon'] !== CANON_VERSION) return bad(`canon must be "${CANON_VERSION}"`);
  if (v['rng'] !== RNG_VERSION) return bad(`rng must be "${RNG_VERSION}"`);
  if (!isIntString(v['engineAbi'])) return bad('engineAbi must be an IntString');
  if (typeof v['archiveFormat'] !== 'string' || v['archiveFormat'] === '') return bad('archiveFormat must be a string');
  if (!isHex64(v['genesisHash'])) return bad('genesisHash must be a Hex64');
  try {
    canonicalize(v); // the stored form is C1: no numbers anywhere (e.g. inside parent)
  } catch (e) {
    return bad(`not a C1 value: ${messageOf(e)}`);
  }
  return v as WorldManifest;
}

/** The C1 text stored in meta['manifest']. */
export function manifestText(manifest: WorldManifest): string {
  return canonicalize(validateManifest(manifest));
}

/** Strictly parse and validate stored or archived manifest text. */
export function parseManifest(text: string | Uint8Array): WorldManifest {
  let value: unknown;
  try {
    value = parseStrict(text);
  } catch (e) {
    throw new StoreError('INVALID_MANIFEST', `${MANIFEST_SCHEMA}: ${messageOf(e)}`, e);
  }
  return validateManifest(value);
}
