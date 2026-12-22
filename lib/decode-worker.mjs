// Bounded image decode worker (Gate 3). Runs in a worker_thread so
// CPU-intensive synchronous decoding never blocks the main process:
// jpeg-js decode is fully synchronous CPU work, and pngjs sync read is
// too. The parent enforces dimension/pixel limits BEFORE dispatch,
// a decode timeout with worker termination, and a concurrency cap.
// This worker only decodes; it has no filesystem or network access use.
import { parentPort } from 'node:worker_threads';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const jpeg = require('jpeg-js');
const { PNG } = require('pngjs');

parentPort.on('message', ({ format, buffer }) => {
  try {
    const buf = Buffer.from(buffer);
    let width, height, data;
    if (format === 'jpeg') {
      const out = jpeg.decode(buf, { useTArray: true, maxMemoryUsageInMB: 256 });
      if (!out || !out.width || !out.height || !out.data) throw new Error('jpeg decode produced no image');
      ({ width, height, data } = out);
    } else if (format === 'png') {
      const out = PNG.sync.read(buf, { checkCRC: true });
      if (!out || !out.width || !out.height || !out.data) throw new Error('png decode produced no image');
      ({ width, height, data } = out);
    } else {
      throw new Error(`unsupported format ${format}`);
    }
    if (data.length < width * height * 4) throw new Error('decoded pixel data truncated');
    parentPort.postMessage({ ok: true, width, height, pixelBytes: data.length });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: String(e && e.message || e).slice(0, 300) });
  }
});
