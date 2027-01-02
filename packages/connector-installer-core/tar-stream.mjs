// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createRequire } from "node:module";
import { join } from "node:path";
import { createGunzip } from "node:zlib";

const requireFromTarReader = (() => {
  try {
    return createRequire(import.meta.url);
  } catch {
    // The unchanged mutation control imports a transformed copy as a data URL.
    return createRequire(join(process.cwd(), "package.json"));
  }
})();
const { Parser } = requireFromTarReader("tar");

const BLOCK_SIZE = 512;
const DEFAULT_MAX_ENTRIES = 10_000;
const DECOMPRESSED_OVERHEAD_BYTES = 16 * 1024 * 1024;
const MAX_EXTENDED_HEADER_BYTES = BLOCK_SIZE * 8;

const TYPE_FILE = new Set(["0", "\0"]);
const TYPE_DIRECTORY = "5";
const TYPE_GNU_LONGNAME = "L";
const TYPE_GNU_LONGLINK = "K";
const TYPE_PAX_NEXT = "x";
const TYPE_PAX_GLOBAL = "g";
const METADATA_TYPES = new Set([
  TYPE_GNU_LONGNAME,
  TYPE_GNU_LONGLINK,
  TYPE_PAX_NEXT,
  TYPE_PAX_GLOBAL,
]);
const INFORMATIONAL_PAX_KEYS = new Set([
  "mtime",
  "atime",
  "ctime",
  "uid",
  "gid",
  "uname",
  "gname",
  "comment",
]);
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function asError(error) {
  return error instanceof Error ? error : new Error(String(error));
}

function readString(block, offset, length, label) {
  const field = block.subarray(offset, offset + length);
  const nul = field.indexOf(0);
  try {
    return STRICT_UTF8.decode(nul < 0 ? field : field.subarray(0, nul));
  } catch {
    throw new Error(`archive contains a ${label} that is not valid UTF-8`);
  }
}

function assertZeroPadded(block, offset, length, label) {
  const field = block.subarray(offset, offset + length);
  const nul = field.indexOf(0);
  if (nul >= 0 && field.subarray(nul).some((byte) => byte !== 0)) {
    throw new Error(`archive contains a ${label} with bytes after its end`);
  }
}

/** The binary number form starts with 0x80 (positive) or 0xff (negative). */
function assertReadableNumber(block, offset, length) {
  const lead = block[offset];
  if (!(lead & 0x80)) return;
  if (lead === 0x80 || lead === 0xff) {
    const digits = BigInt(`0x${block.toString("hex", offset + 1, offset + length)}`);
    const value = lead === 0x80 ? digits : digits - (1n << BigInt(8 * (length - 1)));
    if (value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) return;
  }
  throw new Error("archive contains an unreadable number in a member header");
}

/** node-tar skips these fields. A header it cannot read whole is refused here. */
function assertHeaderFields(block, name, prefix, type) {
  for (const [offset, length] of [
    [100, 8], // mode
    [108, 8], // uid
    [116, 8], // gid
    [136, 12], // mtime
    [329, 8], // device major
    [337, 8], // device minor
  ]) {
    assertReadableNumber(block, offset, length);
  }
  assertZeroPadded(block, 0, 100, "member name");
  if (block[475] === 0) {
    // A 130-byte prefix leaves room for the access and change times.
    assertZeroPadded(block, 345, 130, "member name prefix");
    assertReadableNumber(block, 476, 12);
    assertReadableNumber(block, 488, 12);
  } else {
    assertZeroPadded(block, 345, 155, "member name prefix");
  }
  if (prefix && block.toString("latin1", 257, 265) !== "ustar\x0000") {
    throw new Error("archive uses a member name prefix with an unsupported ustar version");
  }
  if (!name && !prefix && METADATA_TYPES.has(type)) {
    throw new Error("archive contains an extended header without a name");
  }
}

function readSize(block) {
  const offset = 124;
  const length = 12;
  if (block[offset] & 0x80) {
    let value = 0n;
    for (let index = offset + 1; index < offset + length; index += 1) {
      value = (value << 8n) | BigInt(block[index]);
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error("archive declares a member size too large to account for");
    }
    return Number(value);
  }

  const field = block.toString("ascii", offset, offset + length).replace(/\0/g, " ").trim();
  if (!/^[0-7]+$/.test(field)) {
    throw new Error("archive declares an unreadable member size");
  }
  const size = Number.parseInt(field, 8);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error("archive declares an unreadable member size");
  }
  return size;
}

function readPaxSize(value) {
  if (!/^[0-9]+$/.test(value)) {
    throw new Error("archive declares an unreadable PAX member size");
  }
  const size = Number(value);
  if (!Number.isSafeInteger(size)) {
    throw new Error("archive declares a PAX member size too large to account for");
  }
  return size;
}

function parsePaxRecords(body, type) {
  const records = new Map();
  let offset = 0;

  while (offset < body.length) {
    const space = body.indexOf(0x20, offset);
    if (space <= offset) throw new Error("archive contains a malformed PAX record");
    const lengthText = body.toString("latin1", offset, space);
    if (!/^[1-9][0-9]*$/.test(lengthText)) {
      throw new Error("archive contains a malformed PAX record");
    }
    const length = Number(lengthText);
    const end = offset + length;
    if (!Number.isSafeInteger(length) || end > body.length || body[end - 1] !== 0x0a) {
      throw new Error("archive contains a malformed PAX record");
    }

    const equals = body.indexOf(0x3d, space + 1);
    if (equals < 0 || equals >= end - 1) {
      throw new Error("archive contains a malformed PAX record");
    }
    let key;
    let value;
    try {
      key = STRICT_UTF8.decode(body.subarray(space + 1, equals));
      value = STRICT_UTF8.decode(body.subarray(equals + 1, end - 1));
    } catch {
      throw new Error("archive contains a malformed PAX record");
    }

    if (key === "linkpath") throw new Error("archive uses unsupported PAX linkpath");
    if (key !== "path" && key !== "size" && !INFORMATIONAL_PAX_KEYS.has(key)) {
      throw new Error(`archive uses unsupported PAX key "${key}"`);
    }
    if ((key === "path" || key === "size") && value === "") {
      throw new Error(`archive uses unsupported empty PAX ${key}`);
    }
    if ((key === "path" || key === "size") && type === TYPE_PAX_GLOBAL) {
      throw new Error(`archive uses unsupported global PAX ${key}`);
    }
    if (key === "path" && value.includes("\0")) {
      throw new Error("archive uses a PAX path containing a NUL byte");
    }
    records.set(key, value);
    offset = end;
  }

  return records;
}

function parseGnuLongName(body) {
  try {
    const nul = body.indexOf(0);
    return STRICT_UTF8.decode(nul < 0 ? body : body.subarray(0, nul));
  } catch {
    throw new Error("archive contains a GNU long name that is not valid UTF-8");
  }
}

function parserHeaderBlock(block, path, type, rawSize) {
  if (!TYPE_FILE.has(type) || rawSize === 0 || !path.endsWith("/")) return block;

  const lastNameByte = block.subarray(0, 100).findLastIndex((byte) => byte !== 0);
  if (lastNameByte < 0 || block[lastNameByte] !== 0x2f) return block;

  const adjusted = Buffer.from(block);
  adjusted[lastNameByte] = 0;
  adjusted.fill(0x20, 148, 156);
  let checksum = 0;
  for (const byte of adjusted) checksum += byte;
  adjusted.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return adjusted;
}

function effectiveMemberMetadata(nextPax, rawSize) {
  return {
    path: nextPax?.get("path") ?? null,
    size: nextPax?.has("size") ? readPaxSize(nextPax.get("size")) : rawSize,
  };
}

function normalizedMemberDestination(path) {
  return path.split("/").filter((segment) => segment !== "" && segment !== ".").join("/");
}

function isZeroBlock(block) {
  for (const byte of block) {
    if (byte !== 0) return false;
  }
  return true;
}

/**
 * Keep only the small amount of raw framing that node-tar intentionally does
 * not expose. Parser still owns tar header decoding, metadata application,
 * stream ordering and entry bodies; this tap supplies exact raw sizes and
 * metadata bytes for the installer's stricter policy.
 */
function rawArchiveTap({ onHeader, onMetadata }) {
  let state = "header";
  let currentHeader = null;
  let bodyBlocksRemaining = 0;
  let metadataBodyRemaining = 0;
  let metadataBody = [];
  let endBlocks = 0;

  function feed(block) {
    if (state === "body") {
      bodyBlocksRemaining -= 1;
      if (bodyBlocksRemaining === 0) state = "header";
      return block;
    }

    if (state === "metadata") {
      const used = metadataBody.length * BLOCK_SIZE;
      const take = Math.min(BLOCK_SIZE, metadataBodyRemaining - used);
      if (take > 0) metadataBody.push(Buffer.from(block.subarray(0, take)));
      bodyBlocksRemaining -= 1;
      if (bodyBlocksRemaining === 0) {
        onMetadata({
          type: currentHeader.type,
          body: Buffer.concat(metadataBody, metadataBodyRemaining),
        });
        currentHeader = null;
        metadataBody = [];
        metadataBodyRemaining = 0;
        state = "header";
      }
      return block;
    }

    if (state !== "header") {
      throw new Error("archive parser lost track of the current member");
    }

    if (isZeroBlock(block)) {
      endBlocks += 1;
      return block;
    }
    if (endBlocks > 0) {
      throw new Error("archive contains a non-zero block after its first end marker");
    }

    const type = String.fromCharCode(block[156]);
    const name = readString(block, 0, 100, "member name");
    const prefix = readString(block, 345, 155, "member name");
    assertHeaderFields(block, name, prefix, type);
    const rawSize = readSize(block);
    const path = prefix ? `${prefix}/${name}` : name;
    currentHeader = { block: Buffer.from(block), type, rawSize, path };
    onHeader(currentHeader);

    if (METADATA_TYPES.has(type)) {
      if (rawSize > MAX_EXTENDED_HEADER_BYTES) {
        throw new Error("archive declares an implausibly large extended header");
      }
      metadataBodyRemaining = rawSize;
      bodyBlocksRemaining = Math.ceil(rawSize / BLOCK_SIZE);
      if (bodyBlocksRemaining === 0) {
        throw new Error("archive contains an empty extended header");
      }
      state = "metadata";
      return block;
    }

    state = "awaiting-entry";
    return parserHeaderBlock(block, path, type, rawSize);
  }

  return {
    feed,
    beginEntry(size) {
      if (state !== "awaiting-entry" || !currentHeader) {
        throw new Error("archive parser did not expose the current member header");
      }
      bodyBlocksRemaining = Math.ceil(size / BLOCK_SIZE);
      currentHeader = null;
      state = bodyBlocksRemaining === 0 ? "header" : "body";
    },
    currentHeader() {
      return currentHeader;
    },
    sawEndOfArchive() {
      return endBlocks === 2;
    },
    state() {
      return state;
    },
  };
}

function nonEmptyPaxValues(pax) {
  return Object.fromEntries(
    Object.entries(pax ?? {}).filter(([key, value]) => key !== "global" && value !== undefined)
  );
}

function assertParserMetadata(entry) {
  const allowed = new Set([...INFORMATIONAL_PAX_KEYS, "path", "size"]);
  for (const metadata of [entry.extended, entry.globalExtended]) {
    for (const key of Object.keys(nonEmptyPaxValues(metadata))) {
      if (!allowed.has(key)) {
        throw new Error(`archive uses unsupported PAX key "${key}"`);
      }
    }
  }
}

function parserError(error, tap) {
  const message = error instanceof Error ? error.message : String(error);
  if (/Truncated input/.test(message)) {
    return new Error(
      tap.state() === "body"
        ? "archive ends in the middle of a member"
        : "archive ends in the middle of a header block"
    );
  }
  return asError(error);
}

/**
 * Gunzip and parse one archive while enforcing file, input, and entry limits.
 * Returns regular files as `[{ path, buffer }]`, in archive order.
 */
export async function readTarGzEntries(
  buffer,
  {
    maxUnpackedBytes,
    maxDecompressedBytes = Math.min(
      Number.MAX_SAFE_INTEGER,
      maxUnpackedBytes + DECOMPRESSED_OVERHEAD_BYTES
    ),
    maxEntries = DEFAULT_MAX_ENTRIES,
    validateMemberPath = () => {},
    observeDecompressedChunk = () => {},
  } = {}
) {
  if (!Number.isSafeInteger(maxUnpackedBytes) || maxUnpackedBytes < 0) {
    throw new Error("a byte ceiling is required to read an archive");
  }
  if (!Number.isSafeInteger(maxDecompressedBytes) || maxDecompressedBytes < 0) {
    throw new Error("a decompressed-input byte ceiling must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) {
    throw new Error("an archive entry ceiling must be a non-negative safe integer");
  }
  if (typeof observeDecompressedChunk !== "function") {
    throw new Error("observeDecompressedChunk must be a function");
  }

  const gunzip = createGunzip();
  const parser = new Parser({ strict: true });

  const files = [];
  const memberDestinations = new Set();
  let pendingMetadata = [];
  let currentFile = null;
  let declared = 0;
  let entryCount = 0;

  const countEntry = () => {
    entryCount += 1;
    if (entryCount > maxEntries) {
      throw new Error(`archive contains more than ${maxEntries} entries`);
    }
  };

  const tap = rawArchiveTap({
    onHeader({ block, type, rawSize }) {
      countEntry();
      if (type === TYPE_DIRECTORY && rawSize !== 0) {
        throw new Error("archive declares a non-zero directory size");
      }
      if (type === TYPE_GNU_LONGLINK) {
        throw new Error("archive uses unsupported GNU long-link metadata");
      }
      if (!TYPE_FILE.has(type) && type !== TYPE_DIRECTORY && !METADATA_TYPES.has(type)) {
        throw new Error(`Artifact contains unsupported archive entry type "${type}"`);
      }
      // node-tar ignores the link name of an entry that is not a link.
      if (type !== TYPE_PAX_NEXT && type !== TYPE_PAX_GLOBAL && block.subarray(157, 257).some((byte) => byte !== 0)) {
        throw new Error("archive declares a link name for an entry that is not a link");
      }
      // Only global headers may come before an entry's own metadata header.
      const local = pendingMetadata.find((metadata) => metadata.type !== TYPE_PAX_GLOBAL);
      if (local && METADATA_TYPES.has(type)) {
        throw new Error(
          type === TYPE_PAX_GLOBAL || type === local.type
            ? "archive uses consecutive per-entry metadata headers"
            : "archive combines GNU and PAX path overrides for one entry"
        );
      }
    },
    onMetadata({ type, body }) {
      pendingMetadata.push(
        type === TYPE_GNU_LONGNAME
          ? { type, path: parseGnuLongName(body) }
          : { type, records: parsePaxRecords(body, type) }
      );
    },
  });

  const beginEntry = (entry) => {
    const rawHeader = tap.currentHeader();
    if (!rawHeader) throw new Error("archive parser reported an entry without a raw header");
    const parserInferredDirectory = TYPE_FILE.has(rawHeader.type) && entry.header.typeKey === TYPE_DIRECTORY;
    if (
      rawHeader.type !== entry.header.typeKey &&
      !(rawHeader.type === "\0" && entry.header.typeKey === "0") &&
      !parserInferredDirectory
    ) {
      throw new Error("archive parser reported an entry with an unknown header type");
    }
    assertParserMetadata(entry);

    const local = pendingMetadata.find((metadata) => metadata.type !== TYPE_PAX_GLOBAL);
    pendingMetadata = [];
    const effective = effectiveMemberMetadata(local?.records, rawHeader.rawSize);
    const path = local?.path ?? effective.path ?? rawHeader.path;
    const size = effective.size;

    if (rawHeader.type === TYPE_DIRECTORY && size !== 0) {
      throw new Error("archive declares a non-zero directory size");
    }
    const parserExpectedPath =
      TYPE_FILE.has(rawHeader.type) && rawHeader.rawSize > 0 && path.endsWith("/")
        ? path.slice(0, -1)
        : path;
    if (entry.path !== parserExpectedPath || entry.size !== size) {
      throw new Error("archive parser metadata disagrees with raw archive");
    }

    validateMemberPath(path);
    tap.beginEntry(size);
    if (rawHeader.type === TYPE_DIRECTORY) return;

    const destination = normalizedMemberDestination(path);
    if (memberDestinations.has(destination)) {
      throw new Error(`archive contains duplicate member destination "${destination}"`);
    }
    memberDestinations.add(destination);
    declared += size;
    if (declared > maxUnpackedBytes) {
      throw new Error(
        `archive declares ${declared} bytes of members, over the ${maxUnpackedBytes}-byte ceiling`
      );
    }
    currentFile = { path, size, received: 0, chunks: [] };
  };

  const endEntry = () => {
    if (!currentFile) return;
    const { path, size, received, chunks } = currentFile;
    currentFile = null;
    if (received !== size) {
      throw new Error(`archive member ended after ${received} bytes, expected ${size}`);
    }
    files.push({ path, buffer: Buffer.concat(chunks, size) });
  };

  const drainParser = () => {
    for (let event = parser.next(); event; event = parser.next()) {
      if (event.type === "entry") beginEntry(event.entry);
      else if (event.type === "entryEnd") endEntry();
      else if (event.type === "body") {
        if (!currentFile) throw new Error("archive parser reported a body without a member");
        currentFile.received += event.data.length;
        currentFile.chunks.push(Buffer.from(event.data));
      }
    }
  };

  let decompressed = 0;
  let pending = Buffer.alloc(0);
  try {
    gunzip.end(buffer);
    // Leaving this loop, by return or by error, destroys the gunzip stream.
    for await (const chunk of gunzip) {
      decompressed += chunk.length;
      observeDecompressedChunk(chunk.length);
      if (decompressed > maxDecompressedBytes) {
        throw new Error(`decompressed input exceeds the ${maxDecompressedBytes}-byte ceiling`);
      }
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      while (pending.length >= BLOCK_SIZE) {
        parser.push(tap.feed(pending.subarray(0, BLOCK_SIZE)));
        pending = pending.subarray(BLOCK_SIZE);
        drainParser();
        // node-tar ends the archive at the first zero block. Two are required.
        if (!tap.sawEndOfArchive()) continue;
        if (pendingMetadata.length > 0) {
          throw new Error("archive ends with metadata that has no following entry");
        }
        return files;
      }
    }
    parser.push(pending);
    parser.end();
    drainParser();
  } catch (error) {
    throw parserError(error, tap);
  }
  throw new Error(
    pending.length > 0
      ? "archive ends in the middle of a header block"
      : "archive ends before two zero blocks"
  );
}
