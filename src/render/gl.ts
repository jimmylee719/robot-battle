/**
 * 3D 渲染器的入口（P23 原型）：實作和軟體渲染器一樣的 Painter 介面，
 * 真正用 Three.js 畫的部分在 gl3.ts，開打時才非同步載入，沒開 3D 的人不用下載 Three.js。
 * 還沒載完的那幾幀什麼都不畫。
 */
import type { Camera, Painter } from './renderer';
import type { StackModel } from './stack';
import type { GL3 } from './gl3';

/** 這台瀏覽器能不能跑 WebGL2 */
export function webgl2Supported(): boolean {
  try {
    return !!document.createElement('canvas').getContext('webgl2');
  } catch {
    return false;
  }
}

export class GLPainter implements Painter {
  readonly cam: Camera = { x: 0, y: 0, z: 18, angle: 0, zoom: 1, pitch: 0.62, shakeX: 0, shakeY: 0 };
  tag = 0;
  private impl: GL3 | null = null;
  readonly ready: Promise<void>;

  constructor(
    canvas: HTMLCanvasElement,
    public w: number,
    public h: number,
  ) {
    this.ready = import('./gl3').then((m) => {
      this.impl = new m.GL3(canvas, this);
    });
  }

  /** 開發用：場上有幾種模型、幾個實例、幾個三角形 */
  info(): Record<string, number> {
    return this.impl?.info() ?? {};
  }

  resize(w: number, h: number): void {
    this.w = w;
    this.h = h;
  }
  begin(): void {
    this.impl?.begin();
  }
  end(): void {
    this.impl?.end();
  }
  project(x: number, y: number, z: number): [number, number] {
    return this.impl ? this.impl.project(x, y, z) : [this.w / 2, this.h / 2];
  }
  /** 和軟體渲染器同一個公式：越大越靠近鏡頭（場景拿來決定哪幾片圍網要換成稀疏的） */
  viewY(x: number, y: number): number {
    const a = this.cam.angle;
    return (x - this.cam.x) * Math.sin(a) + (y - this.cam.y) * Math.cos(a);
  }
  drawStack(m: StackModel, x: number, y: number, z: number, angle: number, shx = 0, shy = 0): void {
    this.impl?.drawStack(m, x, y, z, angle, shx, shy);
  }
  drawPoint(x: number, y: number, z: number, col: number, size: number): void {
    this.impl?.drawPoint(x, y, z, col, size);
  }
  drawPiece(x: number, y: number, z: number, col: number, sx: number, sy: number, sz: number, rx: number, ry: number, rz: number): void {
    this.impl?.drawPiece(x, y, z, col, sx, sy, sz, rx, ry, rz);
  }
  /** 3D 有真的影子，不用畫假的 */
  shadow(): void {}
  /** 描邊在 gl3.ts 畫（畫的時候 tag 不是 0 的模型都有反向外殼），這裡不用做事 */
  outline(): void {}
  flash(amount: number): void {
    this.impl?.flash(amount);
  }
}
