/**
 * Three.js 的部分（由 gl.ts 非同步載入）。
 *
 * 做法：scene.ts 每幀照舊呼叫 drawStack(模型, 位置, 朝向, 傾斜)，這裡把每個 StackModel
 * 第一次出現時轉成網格（render/mesh.ts），之後同一個模型的每次呼叫都只是 InstancedMesh 的一個實例，
 * 一種模型一次 draw call。所以骨架、招式、倒地、裁判、觀眾的程式碼完全不用改。
 *
 * 座標：模擬是 x、y 在地上、z 往上，而且軟體渲染器的投影是鏡像的（左手座標），
 * 所以整個場景放在 y 軸翻轉的 root 底下，畫出來左右才和原本一樣。
 * 鏡頭照 Camera 的 angle、pitch、zoom 換算成透視鏡頭：在看的那一點上，一個體素在畫面上的大小和原本一樣。
 */
import {
  BackSide,
  BoxGeometry,
  Euler,
  Quaternion,
  Vector2,
  BufferAttribute,
  BufferGeometry,
  Color,
  DirectionalLight,
  Fog,
  Group,
  HemisphereLight,
  InstancedMesh,
  Matrix4,
  MeshBasicMaterial,
  MeshLambertMaterial,
  OrthographicCamera,
  PCFShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  Mesh,
  Scene,
  SRGBColorSpace,
  Vector3,
  WebGLRenderer,
  type Material,
} from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import type { Painter } from './renderer';
import type { StackModel } from './stack';
import { meshModel } from './mesh';

interface Entry {
  geo: BufferGeometry;
  mesh: InstancedMesh;
  cap: number;
  n: number;
  /** 連續幾幀沒用到（太久就丟掉，換外觀時舊模型才不會一直佔記憶體） */
  idle: number;
  /** 描邊（機器人、裁判才有）：放大一點的同一個網格，只畫背面，塗深色；和本體共用實例矩陣 */
  outline?: InstancedMesh;
  outlineGeo?: BufferGeometry;
}

/**
 * 畫質等級：0 最好。開打後量實際的幀時間，平均慢於約 47fps 就自動降一級（只降不升）。
 * 網址 ?q=0～3 可以固定某一級（不自動調）。
 */
const TIERS = [
  { bloom: true, px: 1_050_000, shadow: 2048 },
  { bloom: false, px: 1_050_000, shadow: 2048 },
  { bloom: false, px: 650_000, shadow: 1024 },
  { bloom: false, px: 400_000, shadow: 1024 },
];
/** 描邊多粗（體素） */
const OUTLINE_T = 0.45;

/** 描邊用的網格：每個軸往外撐固定的厚度（方塊零件的邊就一樣粗） */
function outlineGeometry(geo: BufferGeometry): BufferGeometry {
  geo.computeBoundingBox();
  const box = geo.boundingBox!;
  const c = [(box.min.x + box.max.x) / 2, (box.min.y + box.max.y) / 2, (box.min.z + box.max.z) / 2];
  const half = [(box.max.x - box.min.x) / 2, (box.max.y - box.min.y) / 2, (box.max.z - box.min.z) / 2];
  const src = geo.getAttribute('position').array as Float32Array;
  const pos = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const k = i % 3;
    pos[i] = c[k] + (src[i] - c[k]) * ((half[k] + OUTLINE_T) / Math.max(0.5, half[k]));
  }
  const out = new BufferGeometry();
  out.setAttribute('position', new BufferAttribute(pos, 3));
  out.setIndex(geo.getIndex());
  return out;
}

const FOV = 30;
const BG = '#0a0c14';
/** 畫面像素上限（約 1280×800）：高解析度手機也不會畫太多像素 */

export class GL3 {
  private gl: WebGLRenderer;
  private scene = new Scene();
  private root = new Group();
  private camera = new PerspectiveCamera(FOV, 16 / 9, 2, 3000);
  private entries = new Map<StackModel, Entry>();
  private lit = new MeshLambertMaterial({ vertexColors: true });
  private glow = new MeshBasicMaterial({ vertexColors: true });
  private mats: Material[] = [this.lit, this.glow];
  private points: InstancedMesh;
  private pointCap = 1024;
  private pointN = 0;
  private flashAmt = 0;
  private overlay = new Scene();
  private overlayCam = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private overlayMat = new MeshBasicMaterial({ color: 0xffffff, transparent: true, depthTest: false, depthWrite: false });
  private m4 = new Matrix4();
  private v3 = new Vector3();
  private col = new Color();
  private stats = { draws: 0, instances: 0, tris: 0, pieces: 0, points: 0 };
  private outlineMat = new MeshBasicMaterial({ color: '#07080d', side: BackSide });
  private pieces: InstancedMesh;
  private pieceN = 0;
  private quat = new Quaternion();
  private euler = new Euler();
  private scl = new Vector3();
  private key!: DirectionalLight;
  private tier: number;
  private fixedTier: boolean;
  private composer: EffectComposer | null = null;
  private bloom: UnrealBloomPass | null = null;
  /** 自動畫質：量幀時間 */
  private lastEnd = 0;
  private sampleSum = 0;
  private sampleN = 0;
  private warmup = 120;
  /** 連續幾段都太慢（要連續兩段才降級，偶爾卡一下不算） */
  private slowRuns = 0;

  constructor(
    private canvas: HTMLCanvasElement,
    private p: Painter,
  ) {
    const mobile = matchMedia('(pointer: coarse)').matches;
    const q = new URLSearchParams(location.search).get('q');
    this.fixedTier = q !== null && /^[0-3]$/.test(q);
    this.tier = this.fixedTier ? Number(q) : mobile ? 2 : 0;
    this.gl = new WebGLRenderer({ canvas, antialias: !mobile, powerPreference: 'high-performance' });
    this.gl.setPixelRatio(1);
    this.gl.outputColorSpace = SRGBColorSpace;
    this.gl.shadowMap.enabled = true;
    this.gl.shadowMap.type = PCFShadowMap;
    this.gl.setClearColor(BG);
    this.scene.background = new Color(BG);
    this.scene.fog = new Fog(BG, 200, 600);

    this.root.scale.set(1, -1, 1);
    this.scene.add(this.root);
    this.camera.up.set(0, 0, 1);

    // 燈：天光（上藍下暗）當底，一盞從上方斜照的主燈打影子，背後一盞青色的輪廓光（霓虹感）
    this.scene.add(new HemisphereLight('#a9b8ff', '#2a2236', 1.6));
    const key = new DirectionalLight('#fff1dc', 2.4);
    key.position.set(-40, 60, 160);
    key.target.position.set(0, 0, 0);
    key.castShadow = true;
    key.shadow.mapSize.setScalar(TIERS[this.tier].shadow);
    const sc = key.shadow.camera;
    sc.left = -95;
    sc.right = 95;
    sc.top = 95;
    sc.bottom = -95;
    sc.near = 20;
    sc.far = 400;
    key.shadow.bias = -0.0006;
    key.shadow.normalBias = 0.6;
    this.key = key;
    this.root.add(key, key.target);
    const rim = new DirectionalLight('#5ee8ff', 0.9);
    rim.position.set(60, -120, 50);
    this.root.add(rim);

    const box = new BoxGeometry(1, 1, 1);
    this.points = new InstancedMesh(box, new MeshBasicMaterial(), this.pointCap);
    this.points.frustumCulled = false;
    this.points.count = 0;
    this.root.add(this.points);
    // 碎片：受光、會投影子
    this.pieces = new InstancedMesh(box, new MeshLambertMaterial(), 512);
    this.pieces.frustumCulled = false;
    this.pieces.castShadow = true;
    this.pieces.count = 0;
    this.root.add(this.pieces);
    this.applyTier();

    this.overlay.add(new Mesh(new PlaneGeometry(2, 2), this.overlayMat));
  }

  info(): Record<string, number> {
    return { models: this.entries.size, ...this.stats, w: this.canvas.width, h: this.canvas.height, tier: this.tier };
  }

  /** 換畫質等級：發光後製開關、影子解析度（像素上限在 fitCanvas 看） */
  private applyTier(): void {
    const t = TIERS[this.tier];
    // 開發光時自發光的顏色調得比 1 亮，後製只把這些亮的地方暈開
    this.glow.color.setScalar(t.bloom ? 2.4 : 1);
    if (this.key.shadow.mapSize.x !== t.shadow) {
      this.key.shadow.mapSize.setScalar(t.shadow);
      this.key.shadow.map?.dispose();
      this.key.shadow.map = null;
    }
    if (!t.bloom) {
      this.composer?.dispose();
      this.composer = null;
      this.bloom = null;
    }
  }

  private makeComposer(pw: number, ph: number): void {
    const composer = new EffectComposer(this.gl);
    composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new Vector2(pw / 2, ph / 2), 0.85, 0.35, 0.95);
    composer.addPass(this.bloom);
    composer.addPass(new OutputPass());
    composer.setPixelRatio(1);
    composer.setSize(pw, ph);
    this.composer = composer;
  }

  /** 開打後的幀時間太長就降一級 */
  private adapt(): void {
    const now = performance.now();
    const dt = now - this.lastEnd;
    this.lastEnd = now;
    if (this.fixedTier || this.tier >= TIERS.length - 1) return;
    // 背景分頁、切換畫面這種一兩百毫秒的空檔不算
    if (dt <= 0 || dt > 100 || document.hidden) return;
    if (this.warmup > 0) {
      this.warmup--;
      return;
    }
    this.sampleSum += dt;
    if (++this.sampleN < 90) return;
    const avg = this.sampleSum / this.sampleN;
    this.sampleSum = 0;
    this.sampleN = 0;
    this.slowRuns = avg > 21.5 ? this.slowRuns + 1 : 0;
    if (this.slowRuns >= 2) {
      this.slowRuns = 0;
      this.tier++;
      this.applyTier();
      this.warmup = 60;
    }
  }

  private entry(m: StackModel): Entry {
    let e = this.entries.get(m);
    if (e) return e;
    const d = meshModel(m);
    const geo = new BufferGeometry();
    geo.setAttribute('position', new BufferAttribute(d.positions, 3));
    geo.setAttribute('normal', new BufferAttribute(d.normals, 3));
    geo.setAttribute('color', new BufferAttribute(d.colors, 3));
    geo.setIndex(new BufferAttribute(d.index, 1));
    geo.addGroup(0, d.litCount, 0);
    if (d.glowCount) geo.addGroup(d.litCount, d.glowCount, 1);
    e = { geo, mesh: this.makeMesh(geo, 4), cap: 4, n: 0, idle: 0 };
    this.entries.set(m, e);
    return e;
  }

  private makeMesh(geo: BufferGeometry, cap: number): InstancedMesh {
    const mesh = new InstancedMesh(geo, this.mats, cap);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.count = 0;
    this.root.add(mesh);
    return mesh;
  }

  private updateCamera(): void {
    const c = this.p.cam;
    const { w, h } = this.p;
    const pitch = Math.max(0.05, Math.min(0.995, c.pitch));
    const elev = Math.asin(pitch);
    // 在看的那一點上，畫面高 h 像素 = h / zoom 個體素（和原本的正交投影一樣大）
    const dist = h / c.zoom / (2 * Math.tan((FOV * Math.PI) / 360));
    const sa = Math.sin(c.angle);
    const ca = Math.cos(c.angle);
    const ce = Math.cos(elev);
    // 模擬座標裡鏡頭在「靠近畫面下方」那一側（viewY 變大的方向）；y 翻轉換成 three 的座標
    this.camera.position.set(c.x + sa * ce * dist, -(c.y + ca * ce * dist), c.z + pitch * dist);
    this.camera.lookAt(c.x, -c.y, c.z);
    this.camera.aspect = w / h;
    this.camera.near = Math.max(1, dist * 0.1);
    this.camera.far = dist * 6 + 400;
    // 看的那一點在畫面 53% 高的地方（和原本一樣），加上震動
    this.camera.setViewOffset(w, h, -c.shakeX, -h * 0.03 - c.shakeY, w, h);
    this.camera.updateProjectionMatrix();
    const fog = this.scene.fog as Fog;
    fog.near = dist * 1.1;
    fog.far = dist * 3.2 + 200;
  }

  private fitCanvas(): void {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    let pw = Math.max(1, Math.round(rect.width * dpr));
    let ph = Math.max(1, Math.round(rect.height * dpr));
    const k = Math.min(1, Math.sqrt(TIERS[this.tier].px / (pw * ph)));
    pw = Math.round(pw * k);
    ph = Math.round(ph * k);
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.gl.setSize(pw, ph, false);
      this.composer?.setSize(pw, ph);
      this.bloom?.resolution.set(pw / 2, ph / 2);
    }
    if (TIERS[this.tier].bloom && !this.composer) this.makeComposer(pw, ph);
  }

  begin(): void {
    for (const e of this.entries.values()) e.n = 0;
    this.pointN = 0;
    this.pieceN = 0;
    this.flashAmt = 0;
    this.updateCamera();
  }

  project(x: number, y: number, z: number): [number, number] {
    const v = this.v3.set(x, -y, z).project(this.camera);
    return [((v.x + 1) / 2) * this.p.w, ((1 - v.y) / 2) * this.p.h];
  }

  drawStack(m: StackModel, x: number, y: number, z: number, angle: number, shx: number, shy: number): void {
    const e = this.entry(m);
    if (e.n >= e.cap) {
      // 實例不夠：換一個兩倍大的，舊的矩陣抄過去
      const cap = e.cap * 2;
      const mesh = this.makeMesh(e.geo, cap);
      mesh.instanceMatrix.array.set(e.mesh.instanceMatrix.array.subarray(0, e.n * 16));
      this.root.remove(e.mesh);
      e.mesh.dispose();
      e.mesh = mesh;
      e.cap = cap;
      if (e.outline) {
        this.root.remove(e.outline);
        e.outline.dispose();
        e.outline = undefined;
      }
    }
    if (this.p.tag > 0 && !e.outline) {
      e.outlineGeo ??= outlineGeometry(e.geo);
      const o = new InstancedMesh(e.outlineGeo, this.outlineMat, e.cap);
      o.instanceMatrix = e.mesh.instanceMatrix;
      o.frustumCulled = false;
      o.count = 0;
      this.root.add(o);
      e.outline = o;
    }
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    // 旋轉 + 每往上一層往 (shx, shy) 偏（前傾、後仰）+ 位移
    this.m4.set(c, -s, shx, x, s, c, shy, y, 0, 0, 1, z, 0, 0, 0, 1);
    e.mesh.setMatrixAt(e.n++, this.m4);
  }

  drawPoint(x: number, y: number, z: number, col: number, size: number): void {
    if (this.pointN >= this.pointCap) return;
    this.m4.makeScale(size, size, size).setPosition(x, y, z);
    this.points.setMatrixAt(this.pointN, this.m4);
    this.col.setRGB((col & 255) / 255, ((col >>> 8) & 255) / 255, ((col >>> 16) & 255) / 255, SRGBColorSpace);
    this.points.setColorAt(this.pointN, this.col);
    this.pointN++;
  }

  drawPiece(x: number, y: number, z: number, col: number, sx: number, sy: number, sz: number, rx: number, ry: number, rz: number): void {
    if (this.pieceN >= this.pieces.instanceMatrix.count) return;
    this.quat.setFromEuler(this.euler.set(rx, ry, rz));
    this.m4.compose(this.v3.set(x, y, z), this.quat, this.scl.set(sx, sy, sz));
    this.pieces.setMatrixAt(this.pieceN, this.m4);
    this.col.setRGB((col & 255) / 255, ((col >>> 8) & 255) / 255, ((col >>> 16) & 255) / 255, SRGBColorSpace);
    this.pieces.setColorAt(this.pieceN, this.col);
    this.pieceN++;
  }

  flash(amount: number): void {
    this.flashAmt = Math.max(this.flashAmt, amount);
  }

  end(): void {
    this.adapt();
    this.fitCanvas();
    let draws = 0;
    let instances = 0;
    let tris = 0;
    for (const [m, e] of this.entries) {
      e.mesh.count = e.n;
      e.mesh.visible = e.n > 0;
      if (e.outline) {
        e.outline.count = e.n;
        e.outline.visible = e.n > 0;
      }
      if (e.n > 0) {
        e.idle = 0;
        e.mesh.instanceMatrix.needsUpdate = true;
        draws++;
        instances += e.n;
        tris += ((e.geo.index?.count ?? 0) / 3) * e.n;
      } else if (++e.idle > 600) {
        this.root.remove(e.mesh);
        e.mesh.dispose();
        e.geo.dispose();
        if (e.outline) {
          this.root.remove(e.outline);
          e.outline.dispose();
        }
        e.outlineGeo?.dispose();
        this.entries.delete(m);
      }
    }
    this.points.count = this.pointN;
    this.points.instanceMatrix.needsUpdate = true;
    if (this.points.instanceColor) this.points.instanceColor.needsUpdate = true;
    this.pieces.count = this.pieceN;
    this.pieces.instanceMatrix.needsUpdate = true;
    if (this.pieces.instanceColor) this.pieces.instanceColor.needsUpdate = true;
    this.stats = { draws, instances, tris, pieces: this.pieceN, points: this.pointN };

    this.gl.autoClear = true;
    if (this.composer) this.composer.render();
    else this.gl.render(this.scene, this.camera);
    if (this.flashAmt > 0.01) {
      this.overlayMat.opacity = Math.min(1, this.flashAmt);
      this.gl.autoClear = false;
      this.gl.render(this.overlay, this.overlayCam);
    }
  }
}
