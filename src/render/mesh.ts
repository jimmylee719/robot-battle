/**
 * 體素 → 三角網格（給 WebGL 渲染器用，純計算、不碰 WebGL）。
 *
 * 用 greedy meshing：只留看得到的面（旁邊是空的），同一個平面上同顏色的相鄰面合成一個大長方形，
 * 所以一塊 200×200 的地板也只有幾百個三角形。自發光的顏色另外放一組（不受燈光影響）。
 * 座標：體素 (x, y, z) 佔 [x - pivotX, x - pivotX + 1] × [y - pivotY, …] × [z, z + 1]，和 sprite stack 一樣。
 */
import type { PaletteEntry, StackModel } from './stack';
import { VoxelGrid } from './stack';

export interface MeshData {
  positions: Float32Array;
  normals: Float32Array;
  /** 線性色彩空間的 RGB */
  colors: Float32Array;
  /** 先放受光的面，再放自發光的面 */
  index: Uint32Array;
  litCount: number;
  glowCount: number;
}

function toLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function hexRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [toLinear(((n >> 16) & 255) / 255), toLinear(((n >> 8) & 255) / 255), toLinear((n & 255) / 255)];
}

/** 沒有原始體素的模型（外部切片圖）：從切片的像素反推一個體素格 */
function gridFromLayers(m: StackModel): { grid: VoxelGrid; palette: PaletteEntry[] } {
  const grid = new VoxelGrid(m.w, m.h, m.layers.length);
  const palette: PaletteEntry[] = [{ color: '#000000' }];
  const seen = new Map<number, number>();
  m.layers.forEach((L, z) => {
    for (let i = 0; i < L.pixels.length; i++) {
      const c = L.pixels[i];
      if (!c) continue;
      let id = seen.get(c);
      if (id === undefined) {
        id = palette.length;
        seen.set(c, id);
        const r = c & 255;
        const g = (c >>> 8) & 255;
        const b = (c >>> 16) & 255;
        palette.push({ color: '#' + ((r << 16) | (g << 8) | b).toString(16).padStart(6, '0') });
      }
      grid.set(i % m.w, Math.floor(i / m.w), z, id);
    }
  });
  return { grid, palette };
}

export function meshModel(m: StackModel): MeshData {
  const src = m.grid && m.palette ? { grid: m.grid, palette: m.palette } : gridFromLayers(m);
  const { grid, palette } = src;
  const rgb = palette.map((e) => hexRgb(e.color));
  const dims = [grid.w, grid.h, grid.d];
  const pos: number[] = [];
  const nor: number[] = [];
  const col: number[] = [];
  const lit: number[] = [];
  const glow: number[] = [];
  const at = [0, 0, 0];
  const get = (x: number, y: number, z: number): number => grid.get(x, y, z);

  for (let d = 0; d < 3; d++) {
    const u = (d + 1) % 3;
    const v = (d + 2) % 3;
    const W = dims[u];
    const H = dims[v];
    const mask = new Int32Array(W * H);
    for (let i = 0; i <= dims[d]; i++) {
      // 這個平面上每一格：正值 = 朝 +d 的面（顏色），負值 = 朝 -d 的面
      for (let b = 0; b < H; b++)
        for (let a = 0; a < W; a++) {
          at[d] = i - 1;
          at[u] = a;
          at[v] = b;
          const back = get(at[0], at[1], at[2]);
          at[d] = i;
          const front = get(at[0], at[1], at[2]);
          mask[b * W + a] = back && !front ? back : front && !back ? -front : 0;
        }
      // 合併同顏色、同方向的相鄰面
      for (let b = 0; b < H; b++)
        for (let a = 0; a < W; ) {
          const c = mask[b * W + a];
          if (!c) {
            a++;
            continue;
          }
          let wid = 1;
          while (a + wid < W && mask[b * W + a + wid] === c) wid++;
          let hei = 1;
          grow: while (b + hei < H) {
            for (let k = 0; k < wid; k++) if (mask[(b + hei) * W + a + k] !== c) break grow;
            hei++;
          }
          for (let y = 0; y < hei; y++) for (let k = 0; k < wid; k++) mask[(b + y) * W + a + k] = 0;

          const id = Math.abs(c);
          const sign = c > 0 ? 1 : -1;
          const base = pos.length / 3;
          const corner = (da: number, db: number): void => {
            const p = [0, 0, 0];
            p[d] = i;
            p[u] = a + da;
            p[v] = b + db;
            pos.push(p[0] - m.pivotX, p[1] - m.pivotY, p[2]);
            const n = [0, 0, 0];
            n[d] = sign;
            nor.push(n[0], n[1], n[2]);
            const [r, g, bb] = rgb[id] ?? [1, 0, 1];
            col.push(r, g, bb);
          };
          corner(0, 0);
          corner(wid, 0);
          corner(wid, hei);
          corner(0, hei);
          const out = palette[id]?.emissive ? glow : lit;
          // u × v = +d，所以 0-1-2-3 的逆時針順序朝 +d；朝 -d 的反過來
          if (sign > 0) out.push(base, base + 1, base + 2, base, base + 2, base + 3);
          else out.push(base, base + 2, base + 1, base, base + 3, base + 2);
          a += wid;
        }
    }
  }
  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(nor),
    colors: new Float32Array(col),
    index: new Uint32Array([...lit, ...glow]),
    litCount: lit.length,
    glowCount: glow.length,
  };
}
