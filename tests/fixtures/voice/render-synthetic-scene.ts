// Test-only RGB/PNG builder. The shapes are declared fixture data, not artwork.
import { deflateSync } from 'node:zlib';

export type SceneRegion = { id: string; label: string; box: number[]; rgb: number[] };
export type Scene = {
  id: string; width: number; height: number; derived_from?: string;
  background_rgb?: number[]; regions?: SceneRegion[]; qa_constraint?: string;
};

export function resolveScene(id: string, scenes: Scene[], seen = new Set<string>()): Scene & { background_rgb: number[]; regions: SceneRegion[] } {
  if (seen.has(id)) throw new Error(`Cyclic synthetic fixture: ${id}`);
  const scene = scenes.find(item => item.id === id);
  if (!scene) throw new Error(`Unknown synthetic fixture: ${id}`);
  const chain = new Set(seen).add(id);
  const base = scene.derived_from ? resolveScene(scene.derived_from, scenes, chain) : undefined;
  const background_rgb = scene.background_rgb ?? base?.background_rgb;
  const regions = scene.regions ?? base?.regions;
  if (!background_rgb || !regions) throw new Error(`Missing scene geometry: ${id}`);
  return { ...base, ...scene, background_rgb, regions };
}

function chunk(type: string, data: Buffer): Buffer {
  const payload = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  let crc = 0xffffffff;
  for (const byte of payload) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, payload, checksum]);
}

export function renderSyntheticPng(scene: ReturnType<typeof resolveScene>): Buffer {
  const { width, height } = scene;
  if (![width, height].every(value => Number.isInteger(value) && value > 0 && value <= 2048)) throw new Error('Invalid synthetic fixture dimensions');
  const rgb = Buffer.alloc(width * height * 3);
  for (let offset = 0; offset < rgb.length; offset += 3) rgb.set(scene.background_rgb, offset);
  for (const region of scene.regions) {
    const [x, y, w, h] = region.box;
    const left = Math.floor(x * width), top = Math.floor(y * height);
    const right = Math.min(width, Math.ceil((x + w) * width));
    const bottom = Math.min(height, Math.ceil((y + h) * height));
    for (let row = top; row < bottom; row++) {
      for (let column = left; column < right; column++) rgb.set(region.rgb, (row * width + column) * 3);
    }
  }
  const rows = Buffer.alloc(height * (width * 3 + 1));
  for (let row = 0; row < height; row++) rgb.copy(rows, row * (width * 3 + 1) + 1, row * width * 3, (row + 1) * width * 3);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 2; // RGB, 8 bits/channel; no interlace.
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}
