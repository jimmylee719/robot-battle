/**
 * 純畫面特效：粒子、震動、閃白、頓幀、鏡頭推近。
 * 不影響戰鬥結果，所以可以用 Math.random。由 view/director.ts 依戰鬥事件觸發。
 */
import type { Painter } from '../render/renderer';
import { hexToAbgr } from '../render/stack';
import { FENCE_HEIGHT, FLOOR_Z } from '../models/arena';
import { ARENA_RADIUS } from '../sim/arena';

/** 畫面上會擋碎片的身體（機器人、裁判）：直立的圓柱。只給碎片撞，不影響戰鬥。 */
export interface Body {
  x: number;
  y: number;
  r: number;
  h: number;
}

interface Particle {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  color: number;
  size: number;
  life: number;
  /** 重力倍率：碎片 1、火花 0、煙是負的（往上飄） */
  gravity: number;
  /** 每秒速度衰減 */
  drag: number;
  bounce: boolean;
  /** 碎片才有：翻滾的角度、角速度、形狀（長寬高的比例） */
  rot?: [number, number, number];
  spin?: [number, number, number];
  shape?: [number, number, number];
  /** 已經躺平在地上 */
  rest?: boolean;
}

const GRAVITY = 170;
const MAX_PARTICLES = 500;
const SPARK = ['#ffffff', '#ffe066', '#ff8a3c'].map((c) => hexToAbgr(c));
const FLAME = ['#ffe066', '#ff8a3c', '#ff5a2a', '#5ef2ff'].map((c) => hexToAbgr(c));
const SMOKE = ['#3a4254', '#555e70', '#262b38'].map((c) => hexToAbgr(c));
const DUST = ['#5d6c8a', '#7f8aa3', '#39445a'].map((c) => hexToAbgr(c));

function pick(colors: readonly number[]): number {
  return colors[(Math.random() * colors.length) | 0];
}

export class Fx {
  private particles: Particle[] = [];
  private bodies: (Body & { vx: number; vy: number })[] = [];
  private shakeAmp = 0;
  private flashAmt = 0;
  shakeX = 0;
  shakeY = 0;
  /** 還要凍結幾個邏輯 tick（打擊頓幀） */
  hitStop = 0;
  /** 鏡頭額外推近的比例，會自己衰減 */
  zoomKick = 0;
  /** 慢動作：戰鬥邏輯和粒子的時間倍率（1 = 正常速度）。只是播得慢，結果不變。 */
  timeScale = 1;
  private slowLeft = 0;
  private slowTo = 1;
  /** 鏡頭特寫：往 (focusX, focusY) 靠過去的比重 0..1，會自己衰減 */
  focus = 0;
  focusX = 0;
  focusY = 0;

  /** 接下來 seconds 秒（真實時間）用 scale 倍速播 */
  slow(scale: number, seconds: number): void {
    if (this.slowLeft <= 0 || scale <= this.slowTo) this.slowTo = scale;
    this.slowLeft = Math.max(this.slowLeft, seconds);
  }

  /** 正在慢動作（畫面上下會收黑邊） */
  get cinematic(): boolean {
    return this.slowLeft > 0;
  }

  /** 鏡頭特寫某一點 */
  focusOn(x: number, y: number, amount: number): void {
    if (amount < this.focus) return;
    this.focus = amount;
    this.focusX = x;
    this.focusY = y;
  }

  /** 全部歸零（新的一場開始時） */
  calm(): void {
    this.hitStop = 0;
    this.slowLeft = 0;
    this.timeScale = 1;
    this.focus = 0;
    this.zoomKick = 0;
  }

  shake(amp: number): void {
    this.shakeAmp = Math.max(this.shakeAmp, amp);
  }

  flash(amount: number): void {
    this.flashAmt = Math.max(this.flashAmt, amount);
  }

  private add(p: Particle): void {
    if (this.particles.length >= MAX_PARTICLES) this.particles.shift();
    this.particles.push(p);
  }

  /** 零件碎片：會掉到地上彈幾下 */
  debris(x: number, y: number, z: number, colors: readonly number[], count: number, power: number): void {
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const s = (15 + Math.random() * 60) * power;
      this.add({
        x,
        y,
        z: z + Math.random() * 6 - 3,
        vx: Math.cos(a) * s,
        vy: Math.sin(a) * s,
        vz: 30 + Math.random() * 90 * power,
        color: pick(colors),
        size: Math.random() < 0.3 ? 2 : 1,
        // 會留在地上一陣子（可以被踢走），所以活久一點
        life: 2.2 + Math.random() * 2.2,
        gravity: 1,
        drag: 0,
        bounce: true,
        rot: [Math.random() * 6, Math.random() * 6, Math.random() * 6],
        spin: [(Math.random() - 0.5) * 30, (Math.random() - 0.5) * 30, (Math.random() - 0.5) * 30],
        shape: Math.random() < 0.5 ? [1.6, 1, 0.5] : [1.2, 0.8, 0.8],
      });
    }
  }

  sparks(x: number, y: number, z: number, count: number, power = 1): void {
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const s = (50 + Math.random() * 130) * power;
      this.add({
        x,
        y,
        z,
        vx: Math.cos(a) * s,
        vy: Math.sin(a) * s,
        vz: Math.random() * 130 - 30,
        color: pick(SPARK),
        size: 1,
        life: 0.1 + Math.random() * 0.25,
        gravity: 0,
        drag: 6,
        bounce: false,
      });
    }
  }

  /** 順著拳的方向噴出去的一束火花：看得出這一拳是從哪邊打過來的 */
  cone(x: number, y: number, z: number, dx: number, dy: number, count: number, power = 1): void {
    const base = Math.atan2(dy, dx);
    for (let i = 0; i < count; i++) {
      const a = base + (Math.random() - 0.5) * 0.9;
      const s = (90 + Math.random() * 170) * power;
      this.add({
        x,
        y,
        z: z + Math.random() * 4 - 2,
        vx: Math.cos(a) * s,
        vy: Math.sin(a) * s,
        vz: Math.random() * 70 - 10,
        color: pick(SPARK),
        size: Math.random() < 0.25 ? 2 : 1,
        life: 0.12 + Math.random() * 0.3,
        gravity: 0.4,
        drag: 5,
        bounce: false,
      });
    }
  }

  /** 衝擊波：一圈往外擴的亮點 */
  ring(x: number, y: number, z: number, count: number, speed: number, color = SPARK[0]): void {
    const start = Math.random() * Math.PI * 2;
    for (let i = 0; i < count; i++) {
      const a = start + (i / count) * Math.PI * 2;
      this.add({
        x: x + Math.cos(a) * 3,
        y: y + Math.sin(a) * 3,
        z,
        vx: Math.cos(a) * speed,
        vy: Math.sin(a) * speed,
        vz: 0,
        color,
        size: 1,
        life: 0.22,
        gravity: 0,
        drag: 3,
        bounce: false,
      });
    }
  }

  /** 推進器噴焰：往 (dx, dy) 的反方向噴 */
  flame(x: number, y: number, z: number, dx: number, dy: number): void {
    for (let i = 0; i < 3; i++)
      this.add({
        x: x + Math.random() * 4 - 2,
        y: y + Math.random() * 4 - 2,
        z: z + Math.random() * 4 - 2,
        vx: -dx * (40 + Math.random() * 50),
        vy: -dy * (40 + Math.random() * 50),
        vz: Math.random() * 20 - 10,
        color: pick(FLAME),
        size: Math.random() < 0.5 ? 2 : 1,
        life: 0.12 + Math.random() * 0.18,
        gravity: 0,
        drag: 4,
        bounce: false,
      });
  }

  smoke(x: number, y: number, z: number, count: number): void {
    for (let i = 0; i < count; i++)
      this.add({
        x: x + Math.random() * 12 - 6,
        y: y + Math.random() * 12 - 6,
        z,
        vx: Math.random() * 8 - 4,
        vy: Math.random() * 8 - 4,
        vz: 14 + Math.random() * 16,
        color: pick(SMOKE),
        size: 2,
        life: 0.6 + Math.random() * 0.9,
        gravity: 0,
        drag: 0.5,
        bounce: false,
      });
  }

  /** 倒地時貼著地面往外散的塵土 */
  dust(x: number, y: number, count: number): void {
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const s = 30 + Math.random() * 50;
      this.add({
        x: x + Math.cos(a) * 8,
        y: y + Math.sin(a) * 8,
        z: FLOOR_Z + 1,
        vx: Math.cos(a) * s,
        vy: Math.sin(a) * s,
        vz: Math.random() * 12,
        color: pick(DUST),
        size: 2,
        life: 0.25 + Math.random() * 0.35,
        gravity: 0,
        drag: 5,
        bounce: false,
      });
    }
  }

  /** 這一幀身體在哪（scene.ts 每幀給）：順便算出移動速度，碎片被撞到時才會被帶走 */
  setBodies(list: Body[], dt: number): void {
    this.bodies = list.map((b, i) => {
      const last = this.bodies[i];
      const ok = last && dt > 0 && Math.hypot(b.x - last.x, b.y - last.y) < 20;
      return { ...b, vx: ok ? (b.x - last.x) / dt : 0, vy: ok ? (b.y - last.y) / dt : 0 };
    });
  }

  /**
   * 碎片的物理（純畫面）：翻滾、撞地彈跳後躺平、撞圍網彈回來、被機器人和裁判的身體推開或踢走。
   */
  private collide(p: Particle, dt: number): void {
    const half = (p.size * (p.shape?.[2] ?? 1)) / 2;
    // 圍網：圓柱內壁
    const d = Math.hypot(p.x, p.y);
    const wall = ARENA_RADIUS - 0.8;
    if (d > wall && p.z < FLOOR_Z + FENCE_HEIGHT) {
      const nx = p.x / d;
      const ny = p.y / d;
      p.x = nx * wall;
      p.y = ny * wall;
      const vn = p.vx * nx + p.vy * ny;
      if (vn > 0) {
        p.vx -= nx * vn * 1.35;
        p.vy -= ny * vn * 1.35;
        p.vx *= 0.7;
        p.vy *= 0.7;
        p.rest = false;
      }
    }
    // 身體：推出去，碰撞那一刻的相對速度反彈，再加上身體自己的速度（被腳踢到會飛走）
    for (const b of this.bodies) {
      if (p.z > FLOOR_Z + b.h) continue;
      const dx = p.x - b.x;
      const dy = p.y - b.y;
      const dist = Math.hypot(dx, dy);
      const min = b.r + p.size / 2;
      if (dist >= min || dist < 1e-4) continue;
      const nx = dx / dist;
      const ny = dy / dist;
      p.x = b.x + nx * min;
      p.y = b.y + ny * min;
      const rvx = p.vx - b.vx;
      const rvy = p.vy - b.vy;
      const vn = rvx * nx + rvy * ny;
      if (vn < 0) {
        p.vx -= nx * vn * 1.4;
        p.vy -= ny * vn * 1.4;
      }
      const push = Math.max(0, b.vx * nx + b.vy * ny);
      if (push > 5 && p.spin) {
        p.vz = Math.max(p.vz, push * 0.5);
        p.spin[0] += (Math.random() - 0.5) * push;
        p.spin[1] += (Math.random() - 0.5) * push;
        p.rest = false;
      }
    }
    // 地板：用力撞就彈起來、轉得更亂；慢下來就躺平、慢慢停住
    if (p.z - half < FLOOR_Z) {
      p.z = FLOOR_Z + half;
      if (p.vz < -25) {
        p.vz = -p.vz * 0.42;
        p.vx *= 0.7;
        p.vy *= 0.7;
        if (p.spin) for (let k = 0; k < 3; k++) p.spin[k] = p.spin[k] * 0.6 + (Math.random() - 0.5) * 12;
      } else {
        p.vz = 0;
        p.rest = true;
      }
    }
    if (p.rest) {
      const f = Math.exp(-dt * 7);
      p.vx *= f;
      p.vy *= f;
      if (p.spin && p.rot) {
        for (let k = 0; k < 3; k++) p.spin[k] *= Math.exp(-dt * 12);
        // 躺平：x、y 軸的角度收到最近的 90 度
        for (let k = 0; k < 2; k++) {
          const flat = Math.round(p.rot[k] / (Math.PI / 2)) * (Math.PI / 2);
          p.rot[k] += (flat - p.rot[k]) * (1 - Math.exp(-dt * 10));
        }
      }
    }
  }

  update(dt: number): void {
    this.shakeAmp *= Math.exp(-dt * 9);
    if (this.shakeAmp < 0.3) this.shakeAmp = 0;
    this.shakeX = (Math.random() * 2 - 1) * this.shakeAmp;
    this.shakeY = (Math.random() * 2 - 1) * this.shakeAmp;
    this.flashAmt = Math.max(0, this.flashAmt - dt * 5);
    this.zoomKick *= Math.exp(-dt * 7);
    // 慢動作和特寫都用真實時間倒數；粒子跟著慢動作一起變慢
    this.slowLeft = Math.max(0, this.slowLeft - dt);
    this.timeScale += ((this.slowLeft > 0 ? this.slowTo : 1) - this.timeScale) * (1 - Math.exp(-dt * 14));
    this.focus *= Math.exp(-dt * (this.slowLeft > 0 ? 0.6 : 2.2));
    if (this.focus < 0.01) this.focus = 0;
    dt *= this.timeScale;

    for (const p of this.particles) {
      p.life -= dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      p.vz -= GRAVITY * p.gravity * dt;
      if (p.drag > 0) {
        const k = Math.exp(-p.drag * dt);
        p.vx *= k;
        p.vy *= k;
      }
      if (p.rot && p.spin) for (let k = 0; k < 3; k++) p.rot[k] += p.spin[k] * dt;
      if (p.bounce) this.collide(p, dt);
    }
    this.particles = this.particles.filter((p) => p.life > 0);
  }

  draw(r: Painter): void {
    for (const p of this.particles) {
      // 碎片快消失時閃爍
      if (p.bounce && p.life < 0.35 && ((p.life * 30) | 0) & 1) continue;
      if (p.rot && p.shape && r.drawPiece)
        r.drawPiece(p.x, p.y, p.z, p.color, p.size * p.shape[0], p.size * p.shape[1], p.size * p.shape[2], p.rot[0], p.rot[1], p.rot[2]);
      else r.drawPoint(p.x, p.y, p.z + p.size / 2, p.color, p.size);
    }
  }

  /** 最後一步：全畫面閃白 */
  post(r: Painter): void {
    r.flash(this.flashAmt);
  }
}
