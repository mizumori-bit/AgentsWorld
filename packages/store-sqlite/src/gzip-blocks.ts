// Blocked gzip for the compressed archive arch-v1.2 (architecture §4.4).
//
// A blocked gzip file is an ordinary gzip file (RFC 1952) made of several members,
// one per block of at most `blockBytes` uncompressed bytes. Any gzip tool decompresses
// it to the concatenation of the blocks. Each member is written as
//
//   1f 8b 08 04 | 00 00 00 00 | 02 ff        ID1 ID2 CM=deflate FLG=FEXTRA, MTIME=0, XFL=2, OS=255
//   08 00                                    XLEN = 8
//   4d 57 04 00 | <uint32 LE>                extra subfield "MW", 4 bytes: the length of the whole member
//   <raw deflate stream, level 9>
//   <CRC32 LE> | <ISIZE LE>
//
// The fixed header (no time, no OS) makes the bytes depend only on the content, the block
// size and the zlib build. The member length in the header lets a synchronous reader take
// the file one member at a time: memory stays bounded by one block, whatever the file size,
// and a block can be found again from an index of member offsets (random access by content
// offset). Node offers no synchronous streaming inflate, so independent members are what
// keeps the archive code synchronous and streaming at once.
import { closeSync, openSync, readSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { constants, crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

/** Uncompressed bytes per member. */
export const GZIP_BLOCK_BYTES = 1024 * 1024;
/** The longest member a reader accepts (a block of incompressible data plus deflate's overhead, with room to spare). */
const MAX_MEMBER_BYTES = 64 * 1024 * 1024;
/** The most a single member may decompress to. */
const MAX_BLOCK_CONTENT = 64 * 1024 * 1024;
const HEADER_BYTES = 20;
const TRAILER_BYTES = 8;
const HEADER_PREFIX = Buffer.from([0x1f, 0x8b, 0x08, 0x04, 0x00, 0x00, 0x00, 0x00, 0x02, 0xff, 0x08, 0x00, 0x4d, 0x57, 0x04, 0x00]);

/** A file that is not a blocked gzip file as written here, or whose members do not check out. */
export class GzipBlockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GzipBlockError';
  }
}

export type Digest = { readonly bytes: number; readonly sha256: string };
export type BlockedDigest = Digest & { readonly content: Digest };

function writeAll(fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) offset += writeSync(fd, bytes, offset);
}

/** One member holding `block`. */
function member(block: Uint8Array): Buffer {
  const payload = deflateRawSync(block, { level: constants.Z_BEST_COMPRESSION });
  const total = HEADER_BYTES + payload.length + TRAILER_BYTES;
  const out = Buffer.allocUnsafe(total);
  HEADER_PREFIX.copy(out, 0);
  out.writeUInt32LE(total, 16);
  payload.copy(out, HEADER_BYTES);
  out.writeUInt32LE(crc32(block), HEADER_BYTES + payload.length);
  out.writeUInt32LE(block.length >>> 0, HEADER_BYTES + payload.length + 4);
  return out;
}

/**
 * Writes a blocked gzip file to an open descriptor, block by block, and hashes both the
 * compressed bytes and the content as they go. `finish` writes the last (possibly short)
 * block — or one empty member, so that even empty content is a valid gzip file.
 */
export class GzipBlockWriter {
  readonly #fd: number;
  readonly #blockBytes: number;
  readonly #fileHash = createHash('sha256');
  readonly #contentHash = createHash('sha256');
  #pending: Buffer[] = [];
  #pendingBytes = 0;
  #fileBytes = 0;
  #contentBytes = 0;
  #members = 0;
  #finished = false;

  constructor(fd: number, blockBytes: number = GZIP_BLOCK_BYTES) {
    if (!Number.isSafeInteger(blockBytes) || blockBytes < 1 || blockBytes > MAX_BLOCK_CONTENT) throw new RangeError('blockBytes out of range');
    this.#fd = fd;
    this.#blockBytes = blockBytes;
  }

  write(data: Uint8Array): void {
    if (this.#finished) throw new GzipBlockError('write after finish');
    let offset = 0;
    while (offset < data.length) {
      const take = Math.min(data.length - offset, this.#blockBytes - this.#pendingBytes);
      this.#pending.push(Buffer.from(data.buffer, data.byteOffset + offset, take));
      this.#pendingBytes += take;
      offset += take;
      if (this.#pendingBytes === this.#blockBytes) this.#flush();
    }
  }

  #flush(): void {
    const only = this.#pending.length === 1 ? this.#pending[0] : undefined;
    const block = only ?? Buffer.concat(this.#pending, this.#pendingBytes);
    this.#pending = [];
    this.#pendingBytes = 0;
    const bytes = member(block);
    writeAll(this.#fd, bytes);
    this.#fileHash.update(bytes);
    this.#contentHash.update(block);
    this.#fileBytes += bytes.length;
    this.#contentBytes += block.length;
    this.#members += 1;
  }

  finish(): BlockedDigest {
    if (this.#finished) throw new GzipBlockError('finished twice');
    if (this.#pendingBytes > 0 || this.#members === 0) this.#flush();
    this.#finished = true;
    return {
      bytes: this.#fileBytes,
      sha256: this.#fileHash.digest('hex'),
      content: { bytes: this.#contentBytes, sha256: this.#contentHash.digest('hex') },
    };
  }
}

/** The whole of `data` as one blocked gzip buffer (small files, tests). */
export function gzipBlocks(data: Uint8Array, blockBytes: number = GZIP_BLOCK_BYTES): Buffer {
  const parts: Buffer[] = [];
  for (let offset = 0; offset < data.length || parts.length === 0; offset += blockBytes) {
    parts.push(member(data.subarray(offset, Math.min(data.length, offset + blockBytes))));
  }
  return Buffer.concat(parts);
}

/** Header check of one member at `at` in `bytes`; returns the member length. */
function memberLength(bytes: Uint8Array, at: number, where: string): number {
  if (bytes.length - at < HEADER_BYTES) throw new GzipBlockError(`${where}: truncated member header`);
  for (let i = 0; i < HEADER_PREFIX.length; i++) {
    if (bytes[at + i] !== HEADER_PREFIX[i]) throw new GzipBlockError(`${where}: not a member of a blocked gzip file`);
  }
  const length = Buffer.from(bytes.buffer, bytes.byteOffset + at + 16, 4).readUInt32LE(0);
  if (length < HEADER_BYTES + TRAILER_BYTES + 2 || length > MAX_MEMBER_BYTES) throw new GzipBlockError(`${where}: member length ${String(length)} out of range`);
  return length;
}

/** Inflate and check one whole member. */
function inflateMember(bytes: Buffer, where: string): Buffer {
  const payload = bytes.subarray(HEADER_BYTES, bytes.length - TRAILER_BYTES);
  const crc = bytes.readUInt32LE(bytes.length - TRAILER_BYTES);
  const size = bytes.readUInt32LE(bytes.length - 4);
  if (size > MAX_BLOCK_CONTENT) throw new GzipBlockError(`${where}: block of ${String(size)} bytes is too large`);
  let content: Buffer;
  try {
    content = inflateRawSync(payload, { maxOutputLength: Math.max(1, size) });
  } catch (e) {
    throw new GzipBlockError(`${where}: deflate data does not inflate (${e instanceof Error ? e.message : String(e)})`);
  }
  if (content.length !== size || crc32(content) !== crc) throw new GzipBlockError(`${where}: CRC32 or ISIZE does not match the block`);
  return content;
}

/** The content of a whole blocked gzip buffer (small files: snapshots, tests). */
export function gunzipBlocks(bytes: Buffer, what = 'gzip'): Buffer {
  const parts: Buffer[] = [];
  let total = 0;
  for (let at = 0; at < bytes.length; ) {
    const length = memberLength(bytes, at, `${what} member ${String(parts.length)}`);
    if (at + length > bytes.length) throw new GzipBlockError(`${what} member ${String(parts.length)}: truncated`);
    const block = inflateMember(bytes.subarray(at, at + length), `${what} member ${String(parts.length)}`);
    parts.push(block);
    total += block.length;
    at += length;
  }
  if (parts.length === 0) throw new GzipBlockError(`${what}: empty file`);
  return Buffer.concat(parts, total);
}

/** Member start offsets and content start offsets of a blocked gzip file (8 bytes each per block). */
export class BlockIndex {
  #fileStart: Float64Array<ArrayBuffer> = new Float64Array(256);
  #contentStart: Float64Array<ArrayBuffer> = new Float64Array(256);
  #length = 0;

  push(fileStart: number, contentStart: number): void {
    if (this.#length === this.#fileStart.length) {
      const grow = (a: Float64Array<ArrayBuffer>): Float64Array<ArrayBuffer> => {
        const next = new Float64Array(a.length * 2);
        next.set(a);
        return next;
      };
      this.#fileStart = grow(this.#fileStart);
      this.#contentStart = grow(this.#contentStart);
    }
    this.#fileStart[this.#length] = fileStart;
    this.#contentStart[this.#length] = contentStart;
    this.#length += 1;
  }

  get length(): number {
    return this.#length;
  }

  fileStart(i: number): number {
    return this.#fileStart[i] ?? Number.NaN;
  }

  contentStart(i: number): number {
    return this.#contentStart[i] ?? Number.NaN;
  }

  /** The block that holds content offset `offset` (the last block whose content starts at or before it). */
  blockAt(offset: number): number {
    let lo = 0;
    let hi = this.#length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if ((this.#contentStart[mid] ?? Infinity) <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
}

/**
 * One pass over a blocked gzip file: every member is read, checked (header, length, CRC32,
 * ISIZE) and inflated, and its content handed to `onContent` with its content offset.
 * Memory is bounded by one member plus one block. Returns the content digest and the
 * block index. Throws GzipBlockError for anything that is not a well-formed blocked gzip file.
 */
export function scanGzipBlocks(path: string, onContent: (block: Buffer, contentOffset: number) => void): { content: Digest; index: BlockIndex } {
  const fd = openSync(path, 'r');
  const hash = createHash('sha256');
  const index = new BlockIndex();
  try {
    const header = Buffer.allocUnsafe(HEADER_BYTES);
    let filePos = 0;
    let contentPos = 0;
    for (let n = 0; ; n++) {
      const got = readSync(fd, header, 0, HEADER_BYTES, filePos);
      if (got === 0) break;
      const where = `${path} member ${String(n)}`;
      const length = memberLength(got === HEADER_BYTES ? header : header.subarray(0, got), 0, where);
      const bytes = Buffer.allocUnsafe(length);
      let read = 0;
      while (read < length) {
        const r = readSync(fd, bytes, read, length - read, filePos + read);
        if (r === 0) throw new GzipBlockError(`${where}: truncated`);
        read += r;
      }
      const block = inflateMember(bytes, where);
      index.push(filePos, contentPos);
      hash.update(block);
      onContent(block, contentPos);
      filePos += length;
      contentPos += block.length;
    }
    if (index.length === 0) throw new GzipBlockError(`${path}: empty file`);
    return { content: { bytes: contentPos, sha256: hash.digest('hex') }, index };
  } finally {
    closeSync(fd);
  }
}

/**
 * Content bytes [start, end) of a blocked gzip file whose block index is known, inflating
 * only the blocks that hold them. `total` is the content length.
 */
export function readGzipContent(path: string, index: BlockIndex, total: number, start: number, end: number): Buffer {
  if (start < 0 || end > total || end < start) throw new RangeError(`content range ${String(start)}..${String(end)} is out of bounds`);
  if (end === start) return Buffer.alloc(0);
  const fd = openSync(path, 'r');
  try {
    const parts: Buffer[] = [];
    let first = index.blockAt(start);
    let at = index.contentStart(first);
    for (let b = first; at < end && b < index.length; b++) {
      const fileStart = index.fileStart(b);
      const fileEnd = b + 1 < index.length ? index.fileStart(b + 1) : Number.NaN;
      const header = Buffer.allocUnsafe(HEADER_BYTES);
      if (readSync(fd, header, 0, HEADER_BYTES, fileStart) !== HEADER_BYTES) throw new GzipBlockError(`${path}: changed after it was checked`);
      const length = memberLength(header, 0, `${path} member ${String(b)}`);
      if (!Number.isNaN(fileEnd) && fileStart + length !== fileEnd) throw new GzipBlockError(`${path}: changed after it was checked`);
      const bytes = Buffer.allocUnsafe(length);
      let read = 0;
      while (read < length) {
        const r = readSync(fd, bytes, read, length - read, fileStart + read);
        if (r === 0) throw new GzipBlockError(`${path}: changed after it was checked`);
        read += r;
      }
      const block = inflateMember(bytes, `${path} member ${String(b)}`);
      if (index.contentStart(b) !== at) throw new GzipBlockError(`${path}: changed after it was checked`);
      parts.push(block.subarray(Math.max(0, start - at), Math.min(block.length, end - at)));
      at += block.length;
      first = b;
    }
    const out = Buffer.concat(parts);
    if (out.length !== end - start) throw new GzipBlockError(`${path}: changed after it was checked`);
    return out;
  } finally {
    closeSync(fd);
  }
}
