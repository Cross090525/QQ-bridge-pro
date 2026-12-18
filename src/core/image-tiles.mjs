import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mediaPaths } from '../../integrations/media-engine.mjs';

export const IMAGE_SIDE_LIMIT = 8192;
const TILE_EDGE = 2048;
const OVERLAP = 160;
const MAX_TILES = 40;
const run = promisify(execFile);

export function imageTiles({ width, height }) {
  const columns = width > IMAGE_SIDE_LIMIT ? Math.ceil((width - OVERLAP) / (TILE_EDGE - OVERLAP)) : 1;
  const rows = height > IMAGE_SIDE_LIMIT ? Math.ceil((height - OVERLAP) / (TILE_EDGE - OVERLAP)) : 1;
  // Split the other axis too if its length would create very large pieces.
  const nx = columns * rows > 1 && width > TILE_EDGE ? Math.ceil((width - OVERLAP) / (TILE_EDGE - OVERLAP)) : columns;
  const ny = columns * rows > 1 && height > TILE_EDGE ? Math.ceil((height - OVERLAP) / (TILE_EDGE - OVERLAP)) : rows;
  if (nx * ny > MAX_TILES) throw new Error('图片分片数超出处理上限');
  return Array.from({ length: nx * ny }, (_, index) => {
    const x = index % nx * (TILE_EDGE - OVERLAP);
    const y = Math.floor(index / nx) * (TILE_EDGE - OVERLAP);
    return { index: index + 1, x, y, width: Math.min(TILE_EDGE, width - x), height: Math.min(TILE_EDGE, height - y) };
  });
}

export async function cropImageTiles(buffer, tiles, { crop, signal, ffmpeg = mediaPaths().ffmpeg } = {}) {
  if (!tiles.length) return [];
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-image-tiles-'));
  const deadline = Date.now() + 40000;
  try {
    // File extension is deliberately omitted. ffmpeg detects the validated image bytes.
    const input = path.join(directory, 'image');
    await fs.writeFile(input, buffer, { mode: 0o600 });
    const results = [];
    let bytes = 0;
    for (const tile of tiles) {
      signal?.throwIfAborted();
      try {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('裁切时间预算已用完');
        const geometry = [tile.width, tile.height, tile.x, tile.y].join(':');
        const data = crop ? await crop(input, tile) : (await run(ffmpeg, [
          '-v', 'error', '-nostdin', '-protocol_whitelist', 'file,pipe', '-noautorotate', '-threads', '1', '-i', input,
          '-frames:v', '1', '-vf', 'format=rgb24,crop=' + geometry, '-c:v', 'mjpeg', '-q:v', '3', '-threads', '1',
          '-f', 'image2pipe', 'pipe:1',
        ], { encoding: 'buffer', timeout: Math.min(8000, remaining), maxBuffer: 2 * 1024 * 1024, windowsHide: true, signal })).stdout;
        if (!data.length || data.length > 2 * 1024 * 1024 || bytes + data.length > 8 * 1024 * 1024) throw new Error('分片字节数不在范围内');
        bytes += data.length;
        results.push({ ...tile, data });
      } catch {
        signal?.throwIfAborted();
        results.push({ ...tile, failed: true });
      }
    }
    return results;
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}
