import { open } from 'node:fs/promises';

export interface RawLine {
  /** Line bytes without the trailing newline. */
  bytes: Buffer;
  /** Byte offset of the line start in the file. */
  offset: number;
}

const CHUNK = 1 << 20;
const NEWLINE = 0x0a;

/**
 * Yields complete lines of a file starting at `start`, with their byte offsets.
 *
 * A trailing line without a newline is not yielded: a live session may still
 * be writing it. The caller resumes from `offset + bytes.length + 1` of the
 * last line it consumed.
 */
export async function* readLines(path: string, start = 0): AsyncGenerator<RawLine> {
  const handle = await open(path, 'r');
  try {
    const chunk = Buffer.allocUnsafe(CHUNK);
    let pending: Buffer[] = [];
    let pendingLen = 0;
    let lineStart = start;
    let pos = start;

    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, CHUNK, pos);
      if (bytesRead === 0) return;
      pos += bytesRead;

      let from = 0;
      for (;;) {
        const nl = chunk.indexOf(NEWLINE, from);
        if (nl === -1 || nl >= bytesRead) break;
        const tail = chunk.subarray(from, nl);
        const bytes = pending.length ? Buffer.concat([...pending, tail], pendingLen + tail.length) : Buffer.from(tail);
        pending = [];
        pendingLen = 0;
        yield { bytes, offset: lineStart };
        lineStart += bytes.length + 1;
        from = nl + 1;
      }
      if (from < bytesRead) {
        const rest = Buffer.from(chunk.subarray(from, bytesRead));
        pending.push(rest);
        pendingLen += rest.length;
      }
    }
  } finally {
    await handle.close();
  }
}

/** Reads exactly one line's bytes given its offset and length. */
export async function readSpan(path: string, offset: number, length: number): Promise<Buffer> {
  const handle = await open(path, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buf, 0, length, offset);
    return bytesRead === length ? buf : buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}
