#!/usr/bin/env node
// `mw` executable: the sources are TypeScript run directly through tsx (no build step).
import { register } from 'tsx/esm/api';

register();
await import('../src/index.ts');
