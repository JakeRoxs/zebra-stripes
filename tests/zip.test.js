'use strict';

/**
 * In-process coverage tests for scripts/lib/zip.js (ZIP32 writer).
 *
 * Validation is performed with a small independent reader that parses raw
 * archive bytes (EOCD, central directory, local file headers) and verifies
 * CRC32 and the deflated payload directly. No implementation internals of
 * zip.js are inspected.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { createZip } = require('../scripts/lib/zip.js');

// ---------------------------------------------------------------------------
// Independent ZIP reader (parses raw bytes; does not share code with writer)
// ---------------------------------------------------------------------------

const SIG_EOCD = 0x06054b50;
const SIG_CD = 0x02014b50;
const SIG_LFH = 0x04034b50;

function findEocd(buf) {
  // EOCD is the last 22 bytes when there is no comment.
  const tail = buf.subarray(Math.max(0, buf.length - 65557));
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === SIG_EOCD) return tail.subarray(i, i + 22);
  }
  return null;
}

function parseArchive(buf) {
  const eocd = findEocd(buf);
  assert.ok(eocd, 'archive must contain an EOCD record');
  const eocdOffset = buf.length - eocd.length; // last record, no comment
  const countOnDisk = eocd.readUInt16LE(8);
  const totalCount = eocd.readUInt16LE(10);
  const cdSize = eocd.readUInt32LE(12);
  const cdOffset = eocd.readUInt32LE(16);
  const commentLen = eocd.readUInt16LE(20);

  assert.equal(countOnDisk, totalCount);
  assert.equal(eocdOffset + 22 + commentLen, buf.length, 'EOCD must end the archive');

  const central = [];
  let pos = cdOffset;
  for (let i = 0; i < countOnDisk; i++) {
    assert.equal(buf.readUInt32LE(pos), SIG_CD, `central record ${i} signature`);
    const versionMadeBy = buf.readUInt16LE(pos + 4);
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const crc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen2 = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen);
    central.push({
      versionMadeBy, flags, method, crc, compSize, uncompSize,
      name, localOffset, extraLen, commentLen: commentLen2,
    });
    pos += 46 + nameLen + extraLen + commentLen2;
  }
  assert.equal(pos, cdOffset + cdSize, 'central directory size must match records');
  assert.equal(eocdOffset, cdOffset + cdSize, 'EOCD must follow central directory');

  const entries = central.map((c) => {
    const off = c.localOffset;
    assert.equal(buf.readUInt32LE(off), SIG_LFH, `local header for "${c.name}"`);
    const lFlags = buf.readUInt16LE(off + 6);
    const lMethod = buf.readUInt16LE(off + 8);
    const lCrc = buf.readUInt32LE(off + 14);
    const lCompSize = buf.readUInt32LE(off + 18);
    const lUncompSize = buf.readUInt32LE(off + 22);
    const lNameLen = buf.readUInt16LE(off + 26);
    const lExtraLen = buf.readUInt16LE(off + 28);
    const lName = buf.toString('utf8', off + 30, off + 30 + lNameLen);
    const compData = buf.subarray(
      off + 30 + lNameLen + lExtraLen,
      off + 30 + lNameLen + lExtraLen + lCompSize,
    );
    // Cross-check local header against central directory.
    assert.equal(lFlags, c.flags, `flags mismatch for "${c.name}"`);
    assert.equal(lMethod, c.method, `method mismatch for "${c.name}"`);
    assert.equal(lCrc, c.crc, `crc mismatch for "${c.name}"`);
    assert.equal(lCompSize, c.compSize, `comp size mismatch for "${c.name}"`);
    assert.equal(lUncompSize, c.uncompSize, `uncomp size mismatch for "${c.name}"`);
    assert.equal(lName, c.name, `name mismatch for "${c.name}"`);
    return { ...c, compData };
  });

  return { countOnDisk, central, entries, cdOffset, cdSize, commentLen, eocdOffset };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const SAMPLES = [
  { name: 'LICENSE', data: Buffer.from('MIT License text\n'.repeat(50), 'utf8') },
  { name: 'content.js', data: Buffer.from('// content script\n'.repeat(200), 'utf8') },
  { name: 'icons/icon48.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]) },
];

// ---------------------------------------------------------------------------
// Valid archive tests
// ---------------------------------------------------------------------------

describe('createZip: valid archives', () => {
  test('single entry archive is structurally valid and round-trips', () => {
    const buf = createZip([{ name: 'a.txt', data: Buffer.from('hello') }]);
    const zip = parseArchive(buf);
    assert.equal(zip.countOnDisk, 1);
    assert.equal(zip.entries[0].name, 'a.txt');
    assert.equal(zip.entries[0].method, 8, 'method must be deflate (8)');
    assert.ok(zip.entries[0].flags & 0x0800, 'UTF-8 flag must be set');
    assert.equal(zip.entries[0].versionMadeBy, 20, 'version made by must be 2.0');
    const out = zlib.inflateRawSync(zip.entries[0].compData);
    assert.equal(zlib.crc32(out), zip.entries[0].crc, 'CRC must match recomputed value');
    assert.equal(out.toString('utf8'), 'hello');
  });

  test('multi-entry archive preserves order, names, CRCs, and payloads', () => {
    const buf = createZip(SAMPLES);
    const zip = parseArchive(buf);
    assert.equal(zip.countOnDisk, SAMPLES.length);
    assert.deepEqual(zip.entries.map((e) => e.name), SAMPLES.map((s) => s.name));
    for (let i = 0; i < SAMPLES.length; i++) {
      const e = zip.entries[i];
      const out = zlib.inflateRawSync(e.compData);
      assert.equal(e.method, 8);
      assert.ok(e.flags & 0x0800);
      assert.equal(out.length, e.uncompSize);
      assert.equal(zlib.crc32(out), e.crc);
      assert.deepEqual(out, SAMPLES[i].data, `payload mismatch for "${e.name}"`);
    }
  });

  test('duplicate names are preserved as written', () => {
    const buf = createZip([
      { name: 'x/a', data: Buffer.from('1') },
      { name: 'x/a', data: Buffer.from('2') },
    ]);
    const zip = parseArchive(buf);
    assert.deepEqual(zip.entries.map((e) => zlib.inflateRawSync(e.compData).toString()), ['1', '2']);
  });

  test('UTF-8 entry names are written correctly', () => {
    const name = 'emoji/🦓-license.txt';
    const buf = createZip([{ name, data: Buffer.from('zebra') }]);
    const zip = parseArchive(buf);
    assert.equal(zip.entries[0].name, name);
    assert.ok(zip.entries[0].flags & 0x0800);
  });

  test('empty entry data is allowed and stored as zero-length deflate', () => {
    const buf = createZip([{ name: 'empty.txt', data: Buffer.alloc(0) }]);
    const zip = parseArchive(buf);
    const out = zlib.inflateRawSync(zip.entries[0].compData);
    assert.equal(out.length, 0);
    assert.equal(zip.entries[0].uncompSize, 0);
    assert.equal(zlib.crc32(Buffer.alloc(0)), zip.entries[0].crc);
  });

  test('entry count up to 65535 is accepted (boundary)', () => {
    const entries = [];
    for (let i = 0; i < 65535; i++) entries.push({ name: `f${i}`, data: Buffer.from(`d${i}`) });
    const buf = createZip(entries);
    const zip = parseArchive(buf);
    assert.equal(zip.countOnDisk, 65535);
  });

  test('payload at exactly the 100 MiB total limit is accepted', () => {
    const chunk = Buffer.alloc(1024 * 1024, 0x61); // 1 MiB of 'a'
    const entries = [];
    for (let i = 0; i < 100; i++) entries.push({ name: `chunk${i}.bin`, data: chunk });
    const buf = createZip(entries);
    const zip = parseArchive(buf);
    assert.equal(zip.countOnDisk, 100);
    assert.equal(zip.entries[0].uncompSize, 1024 * 1024);
  });
});

// ---------------------------------------------------------------------------
// Validation-boundary tests
// ---------------------------------------------------------------------------

describe('createZip: input shape', () => {
  test('rejects undefined', () => {
    assert.throws(() => createZip(undefined), /at least one entry/);
  });

  test('rejects empty array', () => {
    assert.throws(() => createZip([]), /at least one entry/);
  });

  test('rejects non-array (object)', () => {
    assert.throws(() => createZip({ name: 'a', data: Buffer.from('x') }), /at least one entry/);
  });

  test('rejects non-array (string)', () => {
    assert.throws(() => createZip('a.txt'), /at least one entry/);
  });

  test('rejects entry count above 65535 (boundary)', () => {
    const entries = [];
    for (let i = 0; i < 65536; i++) entries.push({ name: `f${i}`, data: Buffer.from('d') });
    assert.throws(() => createZip(entries), /exceeds 65535/);
  });
});

describe('createZip: entry names', () => {
  const validData = Buffer.from('data');

  const badNameCases = [
    { name: '/absolute.txt', expect: /must not be absolute/ },
    { name: '\\backslash.txt', expect: /must not be absolute|must use forward slashes/ },
    { name: 'dir\\file.txt', expect: /must use forward slashes/ },
    { name: 'nul\0byte.txt', expect: /must not contain NUL/ },
    { name: '', expect: /non-empty string/ },
    { name: 'a//b', expect: /empty or \.\. components/ },
    { name: '../escape.txt', expect: /empty or \.\. components/ },
    { name: 'a/..', expect: /empty or \.\. components/ },
    { name: 'C:windows.txt', expect: /Windows absolute path/ },
    { name: 'z:weird.txt', expect: /Windows absolute path/ },
  ];

  for (const { name, expect } of badNameCases) {
    test(`rejects name ${JSON.stringify(name)}`, () => {
      assert.throws(() => createZip([{ name, data: validData }]), expect);
    });
  }

  test('rejects non-string name (number)', () => {
    assert.throws(() => createZip([{ name: 42, data: validData }]), /non-empty string/);
  });

  test('rejects name exceeding 65535 UTF-8 bytes', () => {
    const name = 'x'.repeat(65536);
    assert.throws(() => createZip([{ name, data: validData }]), /name too long/);
  });

  test('accepts name of exactly 65535 UTF-8 bytes', () => {
    const name = 'y'.repeat(65535);
    const buf = createZip([{ name, data: Buffer.from('ok') }]);
    const zip = parseArchive(buf);
    assert.equal(zip.entries[0].name.length, 65535);
  });

  test('name with forward slashes in a nested directory is fine', () => {
    const buf = createZip([{ name: 'a/b/c/d.txt', data: validData }]);
    assert.equal(parseArchive(buf).entries[0].name, 'a/b/c/d.txt');
  });
});

describe('createZip: entry data', () => {
  test('rejects string data (TypeError, not Buffer)', () => {
    assert.throws(
      () => createZip([{ name: 'a.txt', data: 'hello' }]),
      (err) => err instanceof TypeError && /must have Buffer data/.test(err.message),
    );
  });

  test('rejects missing data property', () => {
    assert.throws(() => createZip([{ name: 'a.txt' }]), /must have Buffer data/);
  });

  test('rejects Uint8Array data (must be Buffer, not just view)', () => {
    assert.throws(
      () => createZip([{ name: 'a.txt', data: new Uint8Array([1, 2]) }]),
      /must have Buffer data/,
    );
  });

  test('accepts Buffer view created with subarray', () => {
    const big = Buffer.from('abcdef');
    const view = big.subarray(2, 5); // cde
    const buf = createZip([{ name: 'a.txt', data: view }]);
    const zip = parseArchive(buf);
    assert.equal(zlib.inflateRawSync(zip.entries[0].compData).toString(), 'cde');
  });

  test('rejects total payload above 100 MiB', () => {
    const chunk = Buffer.alloc(1024 * 1024, 0x61);
    const entries = [];
    for (let i = 0; i < 101; i++) entries.push({ name: `chunk${i}.bin`, data: chunk });
    assert.throws(() => createZip(entries), /total payload exceeds/);
  });
});