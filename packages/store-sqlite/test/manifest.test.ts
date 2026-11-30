import { describe, expect, it } from 'vitest';
import { canonicalize } from '@mw/canon';
import { manifestText, parseInstant, parseManifest, validateManifest } from '../src/index.ts';
import { BASELINE_STEPS, controlRun, manifestFor } from './fixtures.ts';

const control = controlRun(BASELINE_STEPS);
const good = manifestFor(control.commits[0]!, control.env);
const INVALID = expect.objectContaining({ code: 'INVALID_MANIFEST' });

describe('world-manifest-v1 (architecture §4.3)', () => {
  it('accepts the documented shape and round-trips through its stored C1 text', () => {
    expect(validateManifest(good)).toBe(good);
    const text = manifestText(good);
    expect(text).toBe(canonicalize(good));
    expect(text).not.toMatch(/:\s*[0-9]/); // no JSON numbers
    expect(parseManifest(text)).toEqual(good);
    const uuid = { ...good, worldId: '0b9f6c1e-52a0-4a57-9d0e-1f2a3b4c5d6e', lineageId: 'a3c1e0d2-7b64-4c11-8e55-0123456789ab' };
    expect(validateManifest(uuid)).toBe(uuid);
    const seasoned = { ...good, season: { basis: 'utc' as const, startsAt: '2026-12-01T00:00:00Z', endsAt: '2027-03-01T00:00:00.000Z' } };
    expect(validateManifest(seasoned)).toBe(seasoned);
  });

  it('requires every field and nothing else', () => {
    for (const field of Object.keys(good)) {
      const { [field as keyof typeof good]: _dropped, ...rest } = good;
      expect(() => validateManifest(rest)).toThrow(INVALID);
    }
    expect(() => validateManifest({ ...good, extra: 'x' })).toThrow(INVALID);
    expect(() => validateManifest(null)).toThrow(INVALID);
    expect(() => validateManifest([])).toThrow(INVALID);
  });

  it('rejects malformed values', () => {
    const bad: Record<string, unknown>[] = [
      { schema: 'world-manifest-v2' },
      { worldId: '' },
      { worldId: 'has space' },
      { lineageId: 7 },
      { generation: '0' },
      { generation: '01' },
      { generation: 1 },
      { kind: '' },
      { parent: 'p' },
      { parent: { ref: 1 } }, // numbers are outside C1
      { season: { basis: 'local', startsAt: null, endsAt: null } },
      { season: { basis: 'utc', startsAt: null } },
      { season: { basis: 'utc', startsAt: null, endsAt: '2027-03-01' } },
      { season: { basis: 'utc', startsAt: null, endsAt: '2027-02-30T00:00:00Z' } },
      { season: { basis: 'utc', startsAt: '2027-03-01T00:00:00+09:00', endsAt: null } },
      { seed: 'abc' },
      { params: { ...good.params, width: '1' } },
      { params: { ...good.params, extra: 'x' } },
      { gen: 'G1' },
      { rules: '' },
      { canon: 'c2' },
      { rng: 'r2' },
      { engineAbi: 'one' },
      { archiveFormat: '' },
      { genesisHash: '0'.repeat(63) },
    ];
    for (const patch of bad) expect(() => validateManifest({ ...good, ...patch }), JSON.stringify(patch)).toThrow(INVALID);
  });

  it('strictly parses stored text: duplicate keys and number tokens are refused', () => {
    const text = manifestText(good);
    expect(() => parseManifest(text.replace('"generation":"1"', '"generation":1'))).toThrow(INVALID);
    expect(() => parseManifest(`${text.slice(0, -1)},"schema":"world-manifest-v1"}`)).toThrow(INVALID);
    expect(() => parseManifest('not json')).toThrow(INVALID);
  });

  it('parseInstant accepts only exact UTC instants', () => {
    expect(parseInstant('2026-12-01T00:00:00Z')).toBe(Date.UTC(2026, 11, 1));
    expect(parseInstant('2026-12-01T00:00:00.250Z')).toBe(Date.UTC(2026, 11, 1) + 250);
    for (const bad of ['2026-12-01', '2026-12-01T00:00:00', '2026-12-01T00:00:00+00:00', '2026-13-01T00:00:00Z', '2026-12-01T24:00:00Z', '', null, 5]) {
      expect(parseInstant(bad), String(bad)).toBeNull();
    }
  });
});
