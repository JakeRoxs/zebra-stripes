'use strict';

/**
 * Minimal ZIP32 writer for the Zebra Stripes release packaging.
 *
 * Confined to a trusted fixed payload: the staged extension allowlist plus
 * the repository LICENSE. No generic extraction; entries are written in the
 * order given. Compression uses raw deflate (method 8) via node:zlib; CRC32
 * is computed with the built-in zlib.crc32.
 *
 * ZIP32 limits are enforced: at most 65535 entries, entry names <= 65535
 * UTF-8 bytes, no absolute or traversing paths, no backslashes, no NUL bytes.
 * Entry data must be a Buffer of at most 4 GiB.
 */

const zlib = require('node:zlib');

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const VERSION_MADE_BY = 20; // 2.0
const VERSION_NEEDED = 20; // 2.0
const METHOD_DEFLATE = 8;
const UTF8_FLAG = 0x0800; // general purpose bit 11: names are UTF-8
const MAX_ENTRIES = 65535;
const MAX_NAME_BYTES = 65535;
const MAX_DATA_LENGTH = 0xffffffff;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024; // 100 MiB sanity bound

/** Validate a ZIP entry name for portability and bounds. */
function validateEntryName(name) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error('zip entry name must be a non-empty string');
  }
  const bytes = Buffer.byteLength(name, 'utf8');
  if (bytes > MAX_NAME_BYTES) {
    throw new Error(`zip entry name too long: ${bytes} bytes`);
  }
  if (name.startsWith('/') || name.startsWith('\\')) {
    throw new Error(`zip entry name must not be absolute: ${name}`);
  }
  if (name.includes('\\')) {
    throw new Error(`zip entry name must use forward slashes: ${name}`);
  }
  if (name.includes('\0')) {
    throw new Error(`zip entry name must not contain NUL: ${name}`);
  }
  const parts = name.split('/');
  if (parts.some((p) => p === '..' || p === '')) {
    throw new Error(`zip entry name must not contain empty or .. components: ${name}`);
  }
  if (/^[A-Za-z]:/.test(name)) {
    throw new Error(`zip entry name must not be a Windows absolute path: ${name}`);
  }
}

/**
 * Write a ZIP32 archive from an ordered list of entries.
 *
 * @param {{ name: string, data: Buffer }[]} entries
 * @returns {Buffer} the complete archive bytes
 */
function createZip(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('zip requires at least one entry');
  }
  if (entries.length > MAX_ENTRIES) {
    throw new Error(`zip entry count exceeds ${MAX_ENTRIES}`);
  }

  let totalBytes = 0;
  for (const entry of entries) {
    validateEntryName(entry.name);
    if (!Buffer.isBuffer(entry.data)) {
      throw new TypeError(`zip entry "${entry.name}" must have Buffer data`);
    }
    if (entry.data.length > MAX_DATA_LENGTH) {
      throw new Error(`zip entry "${entry.name}" exceeds 4 GiB`);
    }
    totalBytes += entry.data.length;
  }
  if (totalBytes > MAX_TOTAL_BYTES) {
    throw new Error(`zip total payload exceeds ${MAX_TOTAL_BYTES} bytes`);
  }

  const parts = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const compressed = zlib.deflateRawSync(entry.data, { level: 9 });
    const crc = zlib.crc32(entry.data);

    // Local file header (30 bytes fixed)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0);
    lfh.writeUInt16LE(VERSION_NEEDED, 4);
    lfh.writeUInt16LE(UTF8_FLAG, 6); // general purpose bit flag
    lfh.writeUInt16LE(METHOD_DEFLATE, 8);
    lfh.writeUInt16LE(0, 10); // last mod time
    lfh.writeUInt16LE(0x21, 12); // last mod date (1980-01-01)
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(entry.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra field length

    parts.push(lfh, nameBuf, compressed);

    // Central directory file header (46 bytes fixed)
    const cdfh = Buffer.alloc(46);
    cdfh.writeUInt32LE(CENTRAL_DIR_SIG, 0);
    cdfh.writeUInt16LE(VERSION_MADE_BY, 4);
    cdfh.writeUInt16LE(VERSION_NEEDED, 6);
    cdfh.writeUInt16LE(UTF8_FLAG, 8); // general purpose bit flag
    cdfh.writeUInt16LE(METHOD_DEFLATE, 10);
    cdfh.writeUInt16LE(0, 12); // last mod time
    cdfh.writeUInt16LE(0x21, 14); // last mod date
    cdfh.writeUInt32LE(crc, 16);
    cdfh.writeUInt32LE(compressed.length, 20);
    cdfh.writeUInt32LE(entry.data.length, 24);
    cdfh.writeUInt16LE(nameBuf.length, 28);
    cdfh.writeUInt16LE(0, 30); // extra field length
    cdfh.writeUInt16LE(0, 32); // file comment length
    cdfh.writeUInt16LE(0, 34); // disk number start
    cdfh.writeUInt16LE(0, 36); // internal file attributes
    cdfh.writeUInt32LE(0, 38); // external file attributes
    cdfh.writeUInt32LE(offset, 42); // relative offset of local header

    central.push(cdfh, nameBuf);

    offset += 30 + nameBuf.length + compressed.length;
  }

  const cdOffset = offset;
  const cdSize = central.reduce((sum, b) => sum + b.length, 0);

  // End of central directory record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4); // number of this disk
  eocd.writeUInt16LE(0, 6); // disk where CD starts
  eocd.writeUInt16LE(entries.length, 8); // CD records on this disk
  eocd.writeUInt16LE(entries.length, 10); // total CD records
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...parts, ...central, eocd]);
}

module.exports = { createZip };
