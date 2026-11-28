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
  BoxGeometry,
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
}

const FOV = 30;
const BG = '#0a0c14';
/** 畫面像素上限（約 1280×800）：高解析度手機也不會畫太多像素 */
const MAX_PIXELS = 1_050_000;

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
  private stats = { draws: 0, instances: 0, tris: 0 };

  constructor(
    private canvas: HTMLCanvasElement,
    private p: Painter,
  ) {
    const mobile = matchMedia('(pointer: coarse)').matches;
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
    key.shadow.mapSize.set(mobile ? 1024 : 2048, mobile ? 1024 : 2048);
    const sc = key.shadow.camera;
    sc.left = -95;
    sc.right = 95;
    sc.top = 95;
    sc.bottom = -95;
    sc.near = 20;
    sc.far = 400;
    key.shadow.bias = -0.0006;
    key.shadow.normalBias = 0.6;
    this.root.add(key, key.target);
    const rim = new DirectionalLight('#5ee8ff', 0.9);
    rim.position.set(60, -120, 50);
    this.root.add(rim);

    const box = new BoxGeometry(1, 1, 1);
    this.points = new InstancedMesh(box, new MeshBasicMaterial(), this.pointCap);
    this.points.frustumCulled = false;
    this.points.count = 0;
    this.root.add(this.points);

    this.overlay.add(new Mesh(new PlaneGeometry(2, 2), this.overlayMat));
  }

  info(): Record<string, number> {
    return { models: this.entries.size, ...this.stats, w: this.canvas.width, h: this.canvas.height };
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
    const k = Math.min(1, Math.sqrt(MAX_PIXELS / (pw * ph)));
    pw = Math.round(pw * k);
    ph = Math.round(ph * k);
    if (this.canvas.width !== pw || this.canvas.height !== ph) this.gl.setSize(pw, ph, false);
  }

  begin(): void {
    for (const e of this.entries.values()) e.n = 0;
    this.pointN = 0;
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

  flash(amount: number): void {
    this.flashAmt = Math.max(this.flashAmt, amount);
  }

  end(): void {
    this.fitCanvas();
    let draws = 0;
    let instances = 0;
    let tris = 0;
    for (const [m, e] of this.entries) {
      e.mesh.count = e.n;
      e.mesh.visible = e.n > 0;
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
        this.entries.delete(m);
      }
    }
    this.points.count = this.pointN;
    this.points.instanceMatrix.needsUpdate = true;
    if (this.points.instanceColor) this.points.instanceColor.needsUpdate = true;
    this.stats = { draws, instances, tris };

    this.gl.autoClear = true;
    this.gl.render(this.scene, this.camera);
    if (this.flashAmt > 0.01) {
      this.overlayMat.opacity = Math.min(1, this.flashAmt);
      this.gl.autoClear = false;
      this.gl.render(this.overlay, this.overlayCam);
    }
  }
}
