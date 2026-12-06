import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
  FLAVOURS,
  FlavourSpec,
  clamp,
  lerp,
  seg,
  easeOutQuart,
  easeInOutCubic,
  easeOutBack,
  isMobilePortrait,
} from './constants';
import { HeroVideoPipeline } from './heroVideoPipeline';

export interface JarPose {
  x: number;
  y: number;
  h: number;
  rz: number;
}

interface JarInstance {
  spec: FlavourSpec;
  root: THREE.Group;
  spinGroup: THREE.Group;
  lidGroup: THREE.Group;
  bodyMat: THREE.MeshStandardMaterial;
  lidMat: THREE.MeshStandardMaterial;
  labelMat: THREE.MeshStandardMaterial | null;
  labelTex: THREE.CanvasTexture | null;
  bodyBaseColor: THREE.Color;
  lidBaseColor: THREE.Color;
  aspect: number;
  ready: boolean;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function dequantizeGeometry(src: THREE.BufferGeometry): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  const attrs = ['position', 'normal', 'uv'] as const;
  for (const name of attrs) {
    const attr = src.getAttribute(name);
    if (!attr) continue;
    const itemSize = attr.itemSize;
    const count = attr.count;
    const arr = new Float32Array(count * itemSize);
    for (let i = 0; i < count; i++) {
      arr[i * itemSize] = attr.getX(i);
      if (itemSize >= 2) arr[i * itemSize + 1] = attr.getY(i);
      if (itemSize >= 3) arr[i * itemSize + 2] = attr.getZ(i);
    }
    geom.setAttribute(name, new THREE.BufferAttribute(arr, itemSize));
  }
  if (src.index) {
    const idxAttr = src.index;
    const idxArr = new Uint32Array(idxAttr.count);
    for (let i = 0; i < idxAttr.count; i++) {
      idxArr[i] = idxAttr.getX(i);
    }
    geom.setIndex(new THREE.BufferAttribute(idxArr, 1));
  }
  return geom;
}

function splitGeometryByCentroidY(geom: THREE.BufferGeometry, thresholdY: number): {
  bodyGeom: THREE.BufferGeometry;
  lidGeom: THREE.BufferGeometry;
} {
  const pos = geom.getAttribute('position');
  const norm = geom.getAttribute('normal');
  const uv = geom.getAttribute('uv');
  const index = geom.getIndex();

  const bodyPos: number[] = [];
  const bodyNorm: number[] = [];
  const bodyUv: number[] = [];
  const lidPos: number[] = [];
  const lidNorm: number[] = [];
  const lidUv: number[] = [];

  const triCount = index ? index.count / 3 : pos.count / 3;

  const pushVert = (
    pArr: number[],
    nArr: number[],
    uArr: number[],
    vi: number,
  ) => {
    pArr.push(pos.getX(vi), pos.getY(vi), pos.getZ(vi));
    if (norm) nArr.push(norm.getX(vi), norm.getY(vi), norm.getZ(vi));
    if (uv) uArr.push(uv.getX(vi), uv.getY(vi));
  };

  for (let t = 0; t < triCount; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    const cy = (pos.getY(i0) + pos.getY(i1) + pos.getY(i2)) / 3;
    if (cy > thresholdY) {
      pushVert(lidPos, lidNorm, lidUv, i0);
      pushVert(lidPos, lidNorm, lidUv, i1);
      pushVert(lidPos, lidNorm, lidUv, i2);
    } else {
      pushVert(bodyPos, bodyNorm, bodyUv, i0);
      pushVert(bodyPos, bodyNorm, bodyUv, i1);
      pushVert(bodyPos, bodyNorm, bodyUv, i2);
    }
  }

  const makeGeom = (pArr: number[], nArr: number[], uArr: number[]) => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pArr, 3));
    if (nArr.length) g.setAttribute('normal', new THREE.Float32BufferAttribute(nArr, 3));
    else g.computeVertexNormals();
    if (uArr.length) g.setAttribute('uv', new THREE.Float32BufferAttribute(uArr, 2));
    return g;
  };

  return {
    bodyGeom: makeGeom(bodyPos, bodyNorm, bodyUv),
    lidGeom: makeGeom(lidPos, lidNorm, lidUv),
  };
}

function loadImageCORS(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = (e) => reject(e);
    img.src = url;
  });
}

function buildLabelTextureFromStill(
  img: HTMLImageElement,
  cylRadius: number,
  maxAnisotropy: number,
): THREE.CanvasTexture | null {
  const W = img.naturalWidth || img.width;
  const H = img.naturalHeight || img.height;
  if (!W || !H) return null;

  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = W;
  srcCanvas.height = H;
  const sctx = srcCanvas.getContext('2d', { willReadFrequently: true });
  if (!sctx) return null;
  sctx.drawImage(img, 0, 0, W, H);
  const srcData = sctx.getImageData(0, 0, W, H).data;

  // 1. Sample background colour at x = 40 and x = W - 41
  const xL = Math.min(40, W - 1);
  const xR = Math.max(0, W - 41);
  let bgR = 0;
  let bgG = 0;
  let bgB = 0;
  let bgSamples = 0;
  for (let y = Math.floor(H * 0.1); y < Math.floor(H * 0.9); y += 4) {
    const iL = (y * W + xL) * 4;
    const iR = (y * W + xR) * 4;
    bgR += srcData[iL] + srcData[iR];
    bgG += srcData[iL + 1] + srcData[iR + 1];
    bgB += srcData[iL + 2] + srcData[iR + 2];
    bgSamples += 2;
  }
  bgR /= Math.max(1, bgSamples);
  bgG /= Math.max(1, bgSamples);
  bgB /= Math.max(1, bgSamples);

  const colorDist = (idx: number) =>
    Math.hypot(srcData[idx] - bgR, srcData[idx + 1] - bgG, srcData[idx + 2] - bgB);

  // Find jar silhouette top and bottom with threshold 70
  let jarTop = H;
  let jarBot = 0;
  for (let y = 0; y < H; y += 2) {
    let rowHit = false;
    for (let x = Math.floor(W * 0.15); x < Math.floor(W * 0.85); x += 4) {
      if (colorDist((y * W + x) * 4) > 70) {
        rowHit = true;
        break;
      }
    }
    if (rowHit) {
      if (y < jarTop) jarTop = y;
      if (y > jarBot) jarBot = y;
    }
  }
  if (jarBot <= jarTop) return null;
  const jarH = jarBot - jarTop + 1;

  // 2. Label spans jar height fractions 0.330 to 0.804
  const lblTop = clamp(Math.round(jarTop + 0.33 * jarH), 0, H - 1);
  const lblBot = clamp(Math.round(jarTop + 0.804 * jarH), lblTop + 1, H - 1);

  // 3. Find label left and right edges at middle row (threshold 60)
  const midY = Math.round((lblTop + lblBot) / 2);
  let lblLeft = -1;
  let lblRight = -1;
  for (let x = 0; x < W; x++) {
    if (colorDist((midY * W + x) * 4) > 60) {
      lblLeft = x;
      break;
    }
  }
  for (let x = W - 1; x >= 0; x--) {
    if (colorDist((midY * W + x) * 4) > 60) {
      lblRight = x;
      break;
    }
  }
  if (lblLeft < 0 || lblRight <= lblLeft) return null;

  const cx = (lblLeft + lblRight) / 2;
  const rPx = (lblRight - lblLeft) / 2;

  // Median kraft colour from plain-paper rows near top of label (0.04..0.10)
  const kR: number[] = [];
  const kG: number[] = [];
  const kB: number[] = [];
  const kRowStart = Math.round(lblTop + 0.04 * (lblBot - lblTop));
  const kRowEnd = Math.round(lblTop + 0.1 * (lblBot - lblTop));
  const kxStart = Math.round(cx - rPx * 0.45);
  const kxEnd = Math.round(cx + rPx * 0.45);
  for (let y = kRowStart; y <= kRowEnd; y += 2) {
    for (let x = kxStart; x <= kxEnd; x += 4) {
      const idx = (y * W + x) * 4;
      kR.push(srcData[idx]);
      kG.push(srcData[idx + 1]);
      kB.push(srcData[idx + 2]);
    }
  }
  kR.sort((a, b) => a - b);
  kG.sort((a, b) => a - b);
  kB.sort((a, b) => a - b);
  const medR = kR.length ? kR[Math.floor(kR.length / 2)] : 198;
  const medG = kG.length ? kG[Math.floor(kG.length / 2)] : 173;
  const medB = kB.length ? kB[Math.floor(kB.length / 2)] : 138;

  // 4. Unwrap onto 2048-wide canvas, height = 2048 / (2*pi*r*1.012 / 0.5)
  const outW = 2048;
  const outH = Math.max(64, Math.round(outW / ((2 * Math.PI * cylRadius) / 0.5)));
  const outCanvas = document.createElement('canvas');
  outCanvas.width = outW;
  outCanvas.height = outH;
  const octx = outCanvas.getContext('2d');
  if (!octx) return null;

  const outImg = octx.createImageData(outW, outH);
  const dst = outImg.data;
  const maxRad = (74 * Math.PI) / 180;
  const fadeStartRad = (64 * Math.PI) / 180;
  const fadeSpanRad = maxRad - fadeStartRad;

  const colCovered = new Uint8Array(outW);

  for (let u = 0; u < outW; u++) {
    const theta = (u / outW - 0.5) * 2 * Math.PI;
    const absTheta = Math.abs(theta);
    if (absTheta > maxRad) {
      for (let v = 0; v < outH; v++) {
        const di = (v * outW + u) * 4;
        dst[di] = medR;
        dst[di + 1] = medG;
        dst[di + 2] = medB;
        dst[di + 3] = 255;
      }
      continue;
    }

    colCovered[u] = 1;
    const alpha = absTheta <= fadeStartRad ? 1 : clamp(1 - (absTheta - fadeStartRad) / fadeSpanRad, 0, 1);
    const sx = clamp(cx + Math.sin(theta) * rPx, 0, W - 1.001);
    const sx0 = Math.floor(sx);
    const sx1 = Math.min(W - 1, sx0 + 1);
    const fx = sx - sx0;

    for (let v = 0; v < outH; v++) {
      const sy = clamp(lblTop + (v / (outH - 1)) * (lblBot - lblTop), 0, H - 1.001);
      const sy0 = Math.floor(sy);
      const sy1 = Math.min(H - 1, sy0 + 1);
      const fy = sy - sy0;

      const i00 = (sy0 * W + sx0) * 4;
      const i10 = (sy0 * W + sx1) * 4;
      const i01 = (sy1 * W + sx0) * 4;
      const i11 = (sy1 * W + sx1) * 4;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const sr = srcData[i00] * w00 + srcData[i10] * w10 + srcData[i01] * w01 + srcData[i11] * w11;
      const sg = srcData[i00 + 1] * w00 + srcData[i10 + 1] * w10 + srcData[i01 + 1] * w01 + srcData[i11 + 1] * w11;
      const sb = srcData[i00 + 2] * w00 + srcData[i10 + 2] * w10 + srcData[i01 + 2] * w01 + srcData[i11 + 2] * w11;

      const di = (v * outW + u) * 4;
      dst[di] = medR + (sr - medR) * alpha;
      dst[di + 1] = medG + (sg - medG) * alpha;
      dst[di + 2] = medB + (sb - medB) * alpha;
      dst[di + 3] = 255;
    }
  }

  // 5. Flatten studio shading using plain-paper rows near top of label (fractions 0.04..0.10)
  const pRowStart = Math.max(0, Math.floor(outH * 0.04));
  const pRowEnd = Math.min(outH - 1, Math.ceil(outH * 0.1));
  let prof = new Float32Array(outW);
  for (let u = 0; u < outW; u++) {
    let sum = 0;
    let cnt = 0;
    for (let v = pRowStart; v <= pRowEnd; v++) {
      const di = (v * outW + u) * 4;
      sum += 0.299 * dst[di] + 0.587 * dst[di + 1] + 0.114 * dst[di + 2];
      cnt++;
    }
    prof[u] = sum / Math.max(1, cnt);
  }

  // Smooth 3 times with +-20 px box filter
  for (let pass = 0; pass < 3; pass++) {
    const next = new Float32Array(outW);
    for (let u = 0; u < outW; u++) {
      let s = 0;
      let c = 0;
      const a = Math.max(0, u - 20);
      const b = Math.min(outW - 1, u + 20);
      for (let k = a; k <= b; k++) {
        s += prof[k];
        c++;
      }
      next[u] = s / c;
    }
    prof = next;
  }

  let pmax = 1;
  for (let u = 0; u < outW; u++) {
    if (colCovered[u] && prof[u] > pmax) pmax = prof[u];
  }

  for (let u = 0; u < outW; u++) {
    if (!colCovered[u]) continue;
    const gain = clamp(pmax / Math.max(1, prof[u]), 1, 1.7);
    if (gain === 1) continue;
    for (let v = 0; v < outH; v++) {
      const di = (v * outW + u) * 4;
      dst[di] = Math.min(255, dst[di] * gain);
      dst[di + 1] = Math.min(255, dst[di + 1] * gain);
      dst[di + 2] = Math.min(255, dst[di + 2] * gain);
    }
  }

  octx.putImageData(outImg, 0, 0);

  const tex = new THREE.CanvasTexture(outCanvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = Math.min(8, maxAnisotropy);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

export class JarScene {
  private canvas: HTMLCanvasElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private jars: JarInstance[] = [];
  private isSoftwareGl = false;
  private destroyed = false;
  private lastRenderKey = '';
  private readyCount = 0;
  private onStateChange?: () => void;

  constructor(canvas: HTMLCanvasElement, onStateChange?: () => void) {
    this.canvas = canvas;
    this.onStateChange = onStateChange;

    this.isSoftwareGl = (() => {
      try {
        const gl = document.createElement('canvas').getContext('webgl2');
        if (!gl) return true;
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
        const gpu = String(gl.getParameter(param));
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
      } catch {
        return false;
      }
    })();

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: !this.isSoftwareGl,
      powerPreference: 'high-performance',
    });
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.setPixelRatio(this.isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 2));

    this.scene = new THREE.Scene();

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();

    const dirLight = new THREE.DirectionalLight(0xffffff, 0.9);
    dirLight.position.set(-3, 5, 6);
    this.scene.add(dirLight);

    this.camera = new THREE.PerspectiveCamera(18, window.innerWidth / window.innerHeight, 0.1, 100);
    this.camera.position.set(0, 0, 10);
    this.camera.lookAt(0, 0, 0);

    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
    });
    canvas.addEventListener('webglcontextrestored', () => {
      this.lastRenderKey = '';
      this.onStateChange?.();
    });
  }

  async loadAllJars(): Promise<void> {
    const loader = new GLTFLoader();
    loader.setMeshoptDecoder(MeshoptDecoder);
    const maxAniso = this.renderer.capabilities.getMaxAnisotropy();

    for (let i = 0; i < FLAVOURS.length; i++) {
      if (this.destroyed) return;
      const spec = FLAVOURS[i];
      try {
        const gltf = await new Promise<any>((resolve, reject) => {
          loader.load(spec.glbUrl, resolve, undefined, reject);
        });
        if (this.destroyed) return;
        await nextFrame();

        let firstMesh: THREE.Mesh | null = null;
        gltf.scene.traverse((obj: THREE.Object3D) => {
          if (!firstMesh && (obj as THREE.Mesh).isMesh) {
            firstMesh = obj as THREE.Mesh;
          }
        });
        if (!firstMesh) continue;
        const mesh = firstMesh as THREE.Mesh;
        mesh.updateWorldMatrix(true, false);

        const rawGeom = dequantizeGeometry(mesh.geometry);
        rawGeom.applyMatrix4(mesh.matrixWorld);
        rawGeom.computeBoundingBox();
        const box = rawGeom.boundingBox!;
        const center = box.getCenter(new THREE.Vector3());
        const size = box.getSize(new THREE.Vector3());
        const invH = size.y > 0 ? 1 / size.y : 1;

        rawGeom.translate(-center.x, -center.y, -center.z);
        rawGeom.scale(invH, invH, invH);
        rawGeom.computeBoundingBox();
        const normSize = rawGeom.boundingBox!.getSize(new THREE.Vector3());
        const aspect = normSize.x / Math.max(0.001, normSize.y);

        // Find widest radius in y -0.17 to 0.07
        const posAttr = rawGeom.getAttribute('position');
        let maxR = 0.34;
        for (let v = 0; v < posAttr.count; v++) {
          const vy = posAttr.getY(v);
          if (vy >= -0.17 && vy <= 0.07) {
            const r = Math.hypot(posAttr.getX(v), posAttr.getZ(v));
            if (r > maxR) maxR = r;
          }
        }

        const { bodyGeom, lidGeom } = splitGeometryByCentroidY(rawGeom, 0.365);
        rawGeom.dispose();

        const srcMat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial;
        const bodyMat = srcMat.clone();
        const lidMat = srcMat.clone();
        const bodyBaseColor = bodyMat.color.clone();
        const lidBaseColor = lidMat.color.clone();

        const root = new THREE.Group();
        const spinGroup = new THREE.Group();
        const lidGroup = new THREE.Group();

        const bodyMesh = new THREE.Mesh(bodyGeom, bodyMat);
        const lidMesh = new THREE.Mesh(lidGeom, lidMat);
        lidGroup.add(lidMesh);
        spinGroup.add(bodyMesh);
        spinGroup.add(lidGroup);
        root.add(spinGroup);

        // Build crisp label cylinder
        let labelMat: THREE.MeshStandardMaterial | null = null;
        let labelTex: THREE.CanvasTexture | null = null;
        try {
          const stillImg = await loadImageCORS(spec.stillUrl);
          if (!this.destroyed) {
            await nextFrame();
            const cylR = maxR * 1.012;
            labelTex = buildLabelTextureFromStill(stillImg, cylR, maxAniso);
            if (labelTex) {
              const yTop = 0.5 - 0.33 + 0.01;
              const yBot = 0.5 - 0.804 - 0.01;
              const cylH = yTop - yBot;
              const cylGeo = new THREE.CylinderGeometry(cylR, cylR, cylH, 160, 1, true, -Math.PI, Math.PI * 2);
              labelMat = new THREE.MeshStandardMaterial({
                map: labelTex,
                roughness: 0.86,
                metalness: 0,
              });
              const labelMesh = new THREE.Mesh(cylGeo, labelMat);
              labelMesh.position.y = (yTop + yBot) / 2;
              spinGroup.add(labelMesh);
            }
          }
        } catch {
          // Keep GLB native texture if still fails
        }

        root.visible = false;
        this.scene.add(root);

        this.jars[i] = {
          spec,
          root,
          spinGroup,
          lidGroup,
          bodyMat,
          lidMat,
          labelMat,
          labelTex,
          bodyBaseColor,
          lidBaseColor,
          aspect,
          ready: true,
        };
        this.readyCount++;
        this.lastRenderKey = '';
        this.onStateChange?.();
        await nextFrame();
      } catch {
        // Continue loading remaining jars
      }
    }

    if (this.destroyed) return;

    // Pre-upload every texture one per frame
    for (const jar of this.jars) {
      if (!jar || this.destroyed) continue;
      if (jar.labelTex) {
        this.renderer.initTexture(jar.labelTex);
        await nextFrame();
      }
      if (jar.bodyMat.map) {
        this.renderer.initTexture(jar.bodyMat.map);
        await nextFrame();
      }
    }

    if (this.destroyed) return;

    // Pre-compile shaders with all jars briefly visible
    const prevVis = this.jars.map((j) => j?.root.visible ?? false);
    for (const j of this.jars) {
      if (j) j.root.visible = true;
    }
    try {
      if (typeof this.renderer.compileAsync === 'function' && !this.isSoftwareGl) {
        await this.renderer.compileAsync(this.scene, this.camera);
      } else {
        this.renderer.compile(this.scene, this.camera);
      }
    } catch {
      // Ignore compile fallback
    }
    for (let i = 0; i < this.jars.length; i++) {
      if (this.jars[i]) this.jars[i].root.visible = prevVis[i];
    }

    this.lastRenderKey = '';
    this.onStateChange?.();
  }

  static getOrbitPose(vw: number, vh: number): JarPose {
    const mobile = isMobilePortrait(vw, vh);
    const u = Math.min(vw / 1440, vh / 900);
    const uM = Math.min(vw / 390, vh / 844);
    return {
      x: vw / 2,
      y: mobile ? 0.4 * vh : 0.455 * vh,
      h: mobile ? 210 * uM : 420 * u,
      rz: -15,
    };
  }

  static getCarouselPose(vw: number, vh: number): JarPose {
    const mobile = isMobilePortrait(vw, vh);
    const u = Math.min(vw / 1440, vh / 900);
    const uM = Math.min(vw / 390, vh / 844);
    return {
      x: vw / 2,
      y: mobile ? 0.43 * vh : 0.45 * vh,
      h: mobile ? 230 * uM : 340 * u,
      rz: 0,
    };
  }

  getHeroPose(vw: number, vh: number): JarPose {
    const { dx, dy, dw, dh } = HeroVideoPipeline.computeFrameRect(vw, vh);
    const aspect = this.jars[0]?.aspect || 0.735;
    const bodyWidth = 0.209 * dw;
    const h = bodyWidth / aspect;
    const bottomY = dy + 0.8 * dh;
    const y = bottomY - h * 0.5;
    const x = dx + 0.4995 * dw;
    return { x, y, h, rz: 0 };
  }

  private setJarBrightness(jar: JarInstance, b: number): void {
    jar.bodyMat.color.copy(jar.bodyBaseColor).multiplyScalar(b);
    jar.lidMat.color.copy(jar.lidBaseColor).multiplyScalar(b);
    if (jar.labelMat) {
      jar.labelMat.color.setScalar(b);
    }
  }

  private applyPose(jar: JarInstance, pose: JarPose, wpp: number, vw: number, vh: number): void {
    jar.root.position.set((pose.x - vw / 2) * wpp, (vh / 2 - pose.y) * wpp, 0);
    jar.root.scale.setScalar(pose.h * wpp);
    jar.root.rotation.z = THREE.MathUtils.degToRad(pose.rz);
  }

  resize(vw: number, vh: number): void {
    this.camera.aspect = vw / Math.max(1, vh);
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(vw, vh, false);
    this.lastRenderKey = '';
  }

  update(T: number, vw: number, vh: number): void {
    const anyVisible = T > 0 && T <= 8.45 && this.readyCount > 0;
    if (!anyVisible) {
      if (this.canvas.style.visibility !== 'hidden') {
        this.canvas.style.visibility = 'hidden';
      }
      this.lastRenderKey = '';
      return;
    }

    if (this.canvas.style.visibility !== 'visible') {
      this.canvas.style.visibility = 'visible';
    }

    // Fade canvas out at story exit (8.25 -> 8.45)
    const exitOpacity = 1 - seg(T, 8.25, 8.45);
    this.canvas.style.opacity = exitOpacity.toFixed(4);

    const mobile = isMobilePortrait(vw, vh);
    const heroPose = this.getHeroPose(vw, vh);
    const orbitPose = JarScene.getOrbitPose(vw, vh);
    const carPose = JarScene.getCarouselPose(vw, vh);

    const wpp = (2 * 10 * Math.tan(THREE.MathUtils.degToRad(9))) / Math.max(1, vh);

    const desktopOffsets = [0, 0.17, 0.29, 0.39, 0.475, 0.55];
    const mobileOffsets = [0, 0.62, 1.05, 1.4, 1.7, 2.0].map((v) => v * 0.55);
    const slotOffsets = mobile ? mobileOffsets : desktopOffsets;
    const slotScales = [1, 0.68, 0.64, 0.6, 0.57, 0.54];

    const samplePiecewise = (arr: number[], dAbs: number): number => {
      const c = clamp(dAbs, 0, 5);
      const i0 = Math.floor(c);
      const i1 = Math.min(5, i0 + 1);
      return lerp(arr[i0], arr[i1], c - i0);
    };

    let visibleMask = 0;

    for (let i = 0; i < FLAVOURS.length; i++) {
      const jar = this.jars[i];
      if (!jar || !jar.ready) continue;

      if (T <= 1) {
        // 0 < T <= 1: Lid drop on jar 0 only
        if (i !== 0) {
          jar.root.visible = false;
          continue;
        }
        jar.root.visible = true;
        visibleMask |= 1 << i;
        this.applyPose(jar, heroPose, wpp, vw, vh);
        jar.spinGroup.rotation.y = 0;
        this.setJarBrightness(jar, 1);

        if (T < 0.45) {
          jar.lidGroup.visible = false;
          jar.lidGroup.position.y = 0;
        } else {
          jar.lidGroup.visible = true;
          const lp = seg(T, 0.45, 0.85);
          const liftScale = (heroPose.y + heroPose.h) / Math.max(1, heroPose.h) + 0.2;
          jar.lidGroup.position.y = (1 - easeOutBack(lp, 1.15)) * liftScale;
        }
      } else if (T <= 2) {
        // 1 < T <= 2: Hero -> Orbit
        if (i !== 0) {
          jar.root.visible = false;
          continue;
        }
        jar.root.visible = true;
        visibleMask |= 1 << i;
        jar.lidGroup.visible = true;
        jar.lidGroup.position.y = 0;
        jar.spinGroup.rotation.y = 0;
        this.setJarBrightness(jar, 1);

        const e = easeInOutCubic(seg(T, 1, 1.4));
        this.applyPose(
          jar,
          {
            x: lerp(heroPose.x, orbitPose.x, e),
            y: lerp(heroPose.y, orbitPose.y, e),
            h: lerp(heroPose.h, orbitPose.h, e),
            rz: lerp(heroPose.rz, orbitPose.rz, e),
          },
          wpp,
          vw,
          vh,
        );
      } else if (T < 3) {
        // 2 < T < 3: Orbit -> Carousel entry
        jar.lidGroup.visible = true;
        jar.lidGroup.position.y = 0;

        if (i === 0) {
          jar.root.visible = true;
          visibleMask |= 1 << i;
          const e = easeInOutCubic(seg(T, 2.2, 2.8));
          this.applyPose(
            jar,
            {
              x: lerp(orbitPose.x, carPose.x, e),
              y: lerp(orbitPose.y, carPose.y, e),
              h: lerp(orbitPose.h, carPose.h, e),
              rz: lerp(orbitPose.rz, carPose.rz, e),
            },
            wpp,
            vw,
            vh,
          );
          jar.spinGroup.rotation.y = 0;
          this.setJarBrightness(jar, 1);
        } else {
          const rawEntry = seg(T, 2.3, 3) * 1.3 - 0.06 * i;
          if (rawEntry <= 0) {
            jar.root.visible = false;
            continue;
          }
          jar.root.visible = true;
          visibleMask |= 1 << i;
          const e = easeOutQuart(clamp(rawEntry, 0, 1));
          const d = i; // pos = 0
          const slotX = carPose.x + samplePiecewise(slotOffsets, d) * vw;
          const sc = samplePiecewise(slotScales, d);
          const slotY = carPose.y - (1 - sc) * carPose.h * 0.06;
          const rz = -Math.sign(d) * (12 * Math.min(d, 1) + 2 * Math.max(d - 1, 0));
          const x = slotX + (1 - e) * 0.75 * vw;

          this.applyPose(jar, { x, y: slotY, h: carPose.h * sc, rz }, wpp, vw, vh);
          jar.spinGroup.rotation.y = (1 - e) * Math.PI * 2 - clamp(d * 0.22, -0.5, 0.5);
          const bright = Math.max(0.18, lerp(1, 0.3, clamp(d, 0, 1)) - 0.04 * Math.max(d - 1, 0));
          this.setJarBrightness(jar, bright);
        }
      } else {
        // T >= 3: Carousel row
        jar.root.visible = true;
        visibleMask |= 1 << i;
        jar.lidGroup.visible = true;
        jar.lidGroup.position.y = 0;

        const k = Math.min(Math.floor(T - 3), 4);
        const frac = T >= 8 ? 0 : T - 3 - k;
        const easedFrac = easeOutQuart(frac);
        const pos = T >= 8 ? 5 : k + easedFrac;
        const d = i - pos;
        const dAbs = Math.abs(d);
        const signD = d > 0 ? 1 : d < 0 ? -1 : 0;

        const xOff = signD * samplePiecewise(slotOffsets, dAbs) * vw;
        const sc = samplePiecewise(slotScales, dAbs);
        const y = carPose.y - (1 - sc) * carPose.h * 0.06;
        let rz = -signD * (12 * Math.min(dAbs, 1) + 2 * Math.max(dAbs - 1, 0));
        if (dAbs < 0.5 && frac > 0) {
          rz += Math.sin(Math.PI * 2 * frac) * (1 - frac) * 5;
        }

        this.applyPose(jar, { x: carPose.x + xOff, y, h: carPose.h * sc, rz }, wpp, vw, vh);

        const spinGlide = frac > 0 ? -Math.PI * 2 * (1 - easedFrac) : 0;
        jar.spinGroup.rotation.y = spinGlide - clamp(d * 0.22, -0.5, 0.5);

        const bright = Math.max(0.18, lerp(1, 0.3, clamp(dAbs, 0, 1)) - 0.04 * Math.max(dAbs - 1, 0));
        this.setJarBrightness(jar, bright);
      }
    }

    const renderKey = `${T.toFixed(5)}|${vw}x${vh}|${this.readyCount}|${visibleMask}`;
    if (renderKey !== this.lastRenderKey) {
      this.lastRenderKey = renderKey;
      this.renderer.render(this.scene, this.camera);
    }
  }

  destroy(): void {
    this.destroyed = true;
    for (const j of this.jars) {
      if (!j) continue;
      j.labelTex?.dispose();
      j.labelMat?.dispose();
      j.bodyMat.dispose();
      j.lidMat.dispose();
      j.root.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) {
          (o as THREE.Mesh).geometry.dispose();
        }
      });
    }
    this.renderer.dispose();
  }
}
