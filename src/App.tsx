import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  ASSETS,
  CALLOUTS,
  CHUNKS,
  COLORS,
  FLAVOURS,
  clamp,
  easeInOutCubic,
  easeOutBack,
  easeOutCubic,
  easeOutQuart,
  getSegmentDuration,
  getStageBgColor,
  isMobilePortrait,
  lerp,
  mixHex,
  seg,
} from './constants';
import { HeroVideoPipeline } from './heroVideoPipeline';
import { PixelDissolve } from './dissolve';
import { JarScene } from './jarScene';

interface BasketItem {
  key: string;
  name: string;
  price: number;
  qty: number;
  ink: string;
}

function applyReveal(el: HTMLElement | null, p: number, dy: number, blur: number, maxU: number, centerX = false): void {
  if (!el) return;
  const cp = clamp(p, 0, 1);
  if (cp <= 0) {
    el.style.opacity = '0';
    return;
  }
  const e = easeOutCubic(cp);
  el.style.opacity = e.toFixed(4);
  const ty = (1 - e) * dy * maxU;
  el.style.transform = centerX
    ? `translateX(-50%) translate3d(0, ${ty.toFixed(2)}px, 0)`
    : `translate3d(0, ${ty.toFixed(2)}px, 0)`;
  if (blur > 0) {
    const b = (1 - e) * blur;
    el.style.filter = b > 0.05 ? `blur(${b.toFixed(2)}px)` : 'none';
  }
}

export default function App() {
  const [lang, setLang] = useState<'EN' | 'ID'>('EN');
  const [activeFlavourIdx, setActiveFlavourIdx] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [basketOpen, setBasketOpen] = useState(false);
  const [basket, setBasket] = useState<BasketItem[]>([]);
  const [addedToast, setAddedToast] = useState<string | null>(null);
  const [firstFrameReady, setFirstFrameReady] = useState(false);

  // Stage layer refs
  const bgRef = useRef<HTMLDivElement>(null);
  const heroImgRef = useRef<HTMLImageElement>(null);
  const heroCvRef = useRef<HTMLCanvasElement>(null);
  const storyWrapRef = useRef<HTMLDivElement>(null);
  const storyVidRef = useRef<HTMLVideoElement>(null);
  const dissARef = useRef<HTMLCanvasElement>(null);
  const glowRef = useRef<HTMLDivElement>(null);
  const orbitBackRef = useRef<SVGSVGElement>(null);
  const orbitCircleRef = useRef<SVGCircleElement>(null);
  const glRef = useRef<HTMLCanvasElement>(null);
  const orbitRef = useRef<HTMLDivElement>(null);
  const orbitTitleRef = useRef<HTMLDivElement>(null);
  const orbitSubRef = useRef<HTMLDivElement>(null);
  const calloutRefs = useRef<(HTMLDivElement | null)[]>([]);
  const chunksWrapRef = useRef<HTMLDivElement>(null);
  const chunkRefs = useRef<(HTMLDivElement | null)[]>([]);
  const dissBRef = useRef<HTMLCanvasElement>(null);
  const carRef = useRef<HTMLDivElement>(null);
  const carTitleRef = useRef<HTMLDivElement>(null);
  const carSubRef = useRef<HTMLDivElement>(null);
  const carFlavourWrapRef = useRef<HTMLDivElement>(null);
  const carNameRef = useRef<HTMLDivElement>(null);
  const carDescRef = useRef<HTMLDivElement>(null);
  const carControlsRef = useRef<HTMLDivElement>(null);
  const storyUIRef = useRef<HTMLDivElement>(null);
  const storyTextRef = useRef<HTMLDivElement>(null);
  const storyTitleRef = useRef<HTMLDivElement>(null);
  const storyStepRefs = useRef<(HTMLElement | null)[]>([]);
  const navRef = useRef<HTMLElement>(null);
  const hintRef = useRef<HTMLDivElement>(null);

  // Mutable engine state
  const stateRef = useRef({
    heroP: 0,
    heroTarget: 0,
    T: 0,
    Tt: 0,
    lastStepTime: 0,
    lastStepWasCarousel: false,
    lastWheelTime: 0,
    recentPeak: 0,
    queuedDir: 0 as -1 | 0 | 1,
    queuedAt: 0,
    heroHandoffLockUntil: 0,
    reducedMotion: false,
    storyLoaded: false,
    storyPlaying: false,
    lastFlavourShown: 0,
    firstFrameDrawn: false,
    menuOpen: false,
    basketOpen: false,
  });

  stateRef.current.menuOpen = menuOpen;
  stateRef.current.basketOpen = basketOpen;

  const langRef = useRef<'EN' | 'ID'>('EN');
  langRef.current = lang;

  const pipelineRef = useRef<HeroVideoPipeline | null>(null);
  const jarSceneRef = useRef<JarScene | null>(null);
  const dissARendererRef = useRef(new PixelDissolve());
  const dissBRendererRef = useRef(new PixelDissolve());

  const stepState = useCallback((dir: 1 | -1, bypassCooldown = false) => {
    const st = stateRef.current;
    const now = performance.now();

    if (st.T !== st.Tt) {
      st.queuedDir = dir;
      st.queuedAt = now;
      return;
    }

    if (st.T === 0 && st.Tt === 0) {
      if (dir === 1 && st.heroTarget >= 1 && st.heroP > 0.985) {
        st.Tt = 1;
        st.lastStepTime = now;
        st.lastStepWasCarousel = false;
        st.heroHandoffLockUntil = now + 450;
        st.queuedDir = 0;
      }
      return;
    }

    const nextT = clamp(Math.round(st.T) + dir, 0, 9);
    if (nextT === st.T) {
      st.queuedDir = 0;
      return;
    }

    const isCarouselMove = st.T >= 3 && st.T <= 8 && nextT >= 3 && nextT <= 8;
    const requiredCooldown = isCarouselMove || st.lastStepWasCarousel ? 1100 : 350;

    if (!bypassCooldown && now - st.lastStepTime < requiredCooldown) {
      st.queuedDir = dir;
      st.queuedAt = now;
      return;
    }

    if (st.T === 1 && nextT === 0) {
      st.heroTarget = 0.97;
    }

    st.Tt = nextT;
    st.lastStepTime = now;
    st.lastStepWasCarousel = isCarouselMove;
    st.queuedDir = 0;
  }, []);

  const jumpToState = useCallback((target: number) => {
    const st = stateRef.current;
    if (target === 0) {
      st.heroTarget = 0;
      st.heroP = 0;
      st.T = 0;
      st.Tt = 0;
    } else {
      st.heroTarget = 1;
      st.heroP = 1;
      st.T = target;
      st.Tt = target;
    }
    st.queuedDir = 0;
    st.lastStepTime = performance.now();
    setMenuOpen(false);
  }, []);

  const handleAddToBasket = useCallback((flavourIdx: number) => {
    const f = FLAVOURS[clamp(flavourIdx, 0, FLAVOURS.length - 1)];
    setBasket((prev) => {
      const existing = prev.find((item) => item.key === f.key);
      if (existing) {
        return prev.map((item) => (item.key === f.key ? { ...item, qty: item.qty + 1 } : item));
      }
      return [...prev, { key: f.key, name: f.name, price: f.price, qty: 1, ink: f.ink }];
    });
    setAddedToast(f.name);
  }, []);

  useEffect(() => {
    if (!addedToast) return;
    const t = window.setTimeout(() => setAddedToast(null), 1800);
    return () => window.clearTimeout(t);
  }, [addedToast]);

  useEffect(() => {
    const st = stateRef.current;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    st.reducedMotion = mq.matches;
    const onMqChange = (e: MediaQueryListEvent) => {
      st.reducedMotion = e.matches;
    };
    mq.addEventListener('change', onMqChange);

    // Initialize hero video pipeline
    const pipeline = new HeroVideoPipeline({
      onFirstFrame: () => {
        st.firstFrameDrawn = true;
        setFirstFrameReady(true);
      },
    });
    pipelineRef.current = pipeline;
    pipeline.start();

    // Initialize Three.js jar scene
    let jarScene: JarScene | null = null;
    if (glRef.current) {
      jarScene = new JarScene(glRef.current);
      jarSceneRef.current = jarScene;
      jarScene.resize(window.innerWidth, window.innerHeight);
      void jarScene.loadAllJars();
    }

    const onResize = () => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      jarSceneRef.current?.resize(vw, vh);
      pipelineRef.current?.invalidateDraw();
    };
    window.addEventListener('resize', onResize);

    // Wheel input
    const onWheel = (e: WheelEvent) => {
      if (st.menuOpen || st.basketOpen) return;
      e.preventDefault();

      const now = performance.now();
      let delta = e.deltaY;
      if (e.deltaMode === 1) delta *= 40;
      else if (e.deltaMode === 2) delta *= window.innerHeight || 800;

      if (Math.abs(delta) < 0.5) return;

      // Ignore lingering hero momentum right after hand-off
      if (now < st.heroHandoffLockUntil) {
        st.lastWheelTime = now;
        st.recentPeak = Math.max(st.recentPeak * 0.9, Math.abs(delta));
        return;
      }

      if (st.T === 0 && st.Tt === 0) {
        st.heroTarget = clamp(st.heroTarget + delta / 2400, 0, 1);
        st.lastWheelTime = now;
        st.recentPeak = Math.max(st.recentPeak * 0.9, Math.abs(delta));
        if (st.heroTarget >= 1 && st.heroP > 0.985 && delta > 0) {
          st.Tt = 1;
          st.lastStepTime = now;
          st.lastStepWasCarousel = false;
          st.heroHandoffLockUntil = now + 500;
          st.queuedDir = 0;
        }
        return;
      }

      const gapNewGesture = now - st.lastWheelTime > 180;
      const spikeThreshold = Math.max(14, 1.8 * st.recentPeak);
      const isSpike = !gapNewGesture && Math.abs(delta) > spikeThreshold;
      const staleScroll = Math.abs(delta) > 8 && now - st.lastStepTime > 1500;

      if (gapNewGesture) {
        st.recentPeak = Math.abs(delta);
      } else {
        st.recentPeak = Math.max(st.recentPeak * 0.9, Math.abs(delta));
      }
      st.lastWheelTime = now;

      if (gapNewGesture || isSpike || staleScroll) {
        const dir: 1 | -1 = delta > 0 ? 1 : -1;
        stepState(dir);
      }
    };
    window.addEventListener('wheel', onWheel, { passive: false });

    // Touch input
    let touchLastY = 0;
    let touchAccum = 0;
    let touchStepped = false;

    const onTouchStart = (e: TouchEvent) => {
      if (st.menuOpen || st.basketOpen) return;
      if (e.touches.length === 0) return;
      touchLastY = e.touches[0].clientY;
      touchAccum = 0;
      touchStepped = false;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (st.menuOpen || st.basketOpen) return;
      if (e.touches.length === 0) return;
      e.preventDefault();
      const y = e.touches[0].clientY;
      const dy = touchLastY - y;
      touchLastY = y;

      if (st.T === 0 && st.Tt === 0) {
        if (touchStepped) return;
        st.heroTarget = clamp(st.heroTarget + (dy * 2.4) / 2400, 0, 1);
        if (st.heroTarget >= 1 && st.heroP > 0.985 && dy > 0) {
          st.Tt = 1;
          st.lastStepTime = performance.now();
          st.lastStepWasCarousel = false;
          touchStepped = true;
          st.queuedDir = 0;
        }
        return;
      }

      if (touchStepped) return;
      touchAccum += dy;
      if (Math.abs(touchAccum) >= 70) {
        touchStepped = true;
        stepState(touchAccum > 0 ? 1 : -1);
      }
    };

    window.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('touchmove', onTouchMove, { passive: false });

    // Keyboard input
    const onKeyDown = (e: KeyboardEvent) => {
      if (st.menuOpen || st.basketOpen) {
        if (e.key === 'Escape') {
          setMenuOpen(false);
          setBasketOpen(false);
        }
        return;
      }

      const forward = e.key === 'ArrowDown' || e.key === 'PageDown' || e.key === ' ';
      const backward = e.key === 'ArrowUp' || e.key === 'PageUp';
      if (!forward && !backward) return;
      e.preventDefault();

      if (st.T === 0 && st.Tt === 0) {
        if (forward) {
          if (st.heroTarget >= 1 && st.heroP > 0.985) {
            stepState(1);
          } else {
            st.heroTarget = clamp(st.heroTarget + 0.16, 0, 1);
          }
        } else {
          st.heroTarget = clamp(st.heroTarget - 0.16, 0, 1);
        }
        return;
      }

      stepState(forward ? 1 : -1);
    };
    window.addEventListener('keydown', onKeyDown);

    // Main render / animation loop
    let rafId = 0;
    let lastTime = performance.now();

    const tick = (now: number) => {
      const dt = Math.min((now - lastTime) / 1000, 0.1);
      lastTime = now;
      const tSec = now / 1000;

      // Ease heroP toward heroTarget
      if (st.T === 0 && st.Tt === 0) {
        const alpha = 1 - Math.exp(-7 * dt);
        st.heroP += (st.heroTarget - st.heroP) * alpha;
        if (Math.abs(st.heroTarget - st.heroP) < 0.0003) {
          st.heroP = st.heroTarget;
        }
      }

      // Advance T toward Tt (never crossing an integer boundary in one frame)
      if (st.T !== st.Tt) {
        if (st.Tt > st.T) {
          const segIdx = Math.floor(st.T);
          const dur = getSegmentDuration(segIdx, st.reducedMotion);
          const nextInt = segIdx + 1;
          st.T = Math.min(st.T + dt / dur, nextInt, st.Tt);
        } else {
          const segIdx = Math.ceil(st.T) - 1;
          const dur = getSegmentDuration(segIdx, st.reducedMotion);
          const prevInt = Math.max(0, segIdx);
          st.T = Math.max(st.T - dt / dur, prevInt, st.Tt);
        }
      }

      // Fire queued gesture if idle and within 1.6s window
      if (st.queuedDir !== 0 && st.T === st.Tt) {
        if (now - st.queuedAt > 1600) {
          st.queuedDir = 0;
        } else {
          const nextT = clamp(Math.round(st.T) + st.queuedDir, 0, 9);
          const isCar = st.T >= 3 && st.T <= 8 && nextT >= 3 && nextT <= 8;
          const reqCd = isCar || st.lastStepWasCarousel ? 1100 : 350;
          if (now - st.lastStepTime >= reqCd) {
            const dir = st.queuedDir;
            st.queuedDir = 0;
            stepState(dir, true);
          }
        }
      }

      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const mobile = isMobilePortrait(vw, vh);
      const U = Math.min(vw / 1440, vh / 900);
      const uM = Math.min(vw / 390, vh / 844);
      const maxU = Math.max(U, 0.6);
      const T = st.T;

      // 1. Background stage colour
      if (bgRef.current) {
        bgRef.current.style.backgroundColor = getStageBgColor(T);
      }

      // 2 & 3. Hero poster and canvas (visible only while T < 0.45)
      const heroVisible = T < 0.45;
      if (heroImgRef.current) {
        const showPoster = heroVisible && !st.firstFrameDrawn;
        heroImgRef.current.style.visibility = showPoster ? 'visible' : 'hidden';
      }
      if (heroCvRef.current) {
        heroCvRef.current.style.visibility = heroVisible ? 'visible' : 'hidden';
        if (heroVisible && pipelineRef.current) {
          pipelineRef.current.updateAndDraw(heroCvRef.current, st.heroP, st.heroTarget, T, vw, vh);
        }
      }

      // 4. Story video (visible when T > 8.4)
      const storyVisible = T > 8.4;
      if (storyWrapRef.current && storyVidRef.current) {
        storyWrapRef.current.style.visibility = storyVisible ? 'visible' : 'hidden';
        if (storyVisible) {
          if (!st.storyLoaded) {
            st.storyLoaded = true;
            storyVidRef.current.poster = ASSETS.storyPoster;
            storyVidRef.current.src = ASSETS.storyVideo;
          }
          if (!st.storyPlaying) {
            st.storyPlaying = true;
            void storyVidRef.current.play().catch(() => {});
          }
          const vidOp = easeOutCubic(seg(T, 8.45, 8.7));
          storyVidRef.current.style.opacity = vidOp.toFixed(4);
        } else if (st.storyPlaying) {
          st.storyPlaying = false;
          storyVidRef.current.pause();
        }
      }

      // Poses for dissolves & UI
      const heroPose = jarSceneRef.current?.getHeroPose(vw, vh) ?? {
        x: vw / 2,
        y: vh * 0.5,
        h: 340 * U,
        rz: 0,
      };
      const orbitPose = JarScene.getOrbitPose(vw, vh);
      const carPose = JarScene.getCarouselPose(vw, vh);

      // 5. Dissolve A (under 3D jars: white 0..0.45, dark 2..2.35)
      if (dissARef.current) {
        if (T > 0 && T <= 0.45) {
          const eased = easeInOutCubic(seg(T, 0, 0.45));
          dissARendererRef.current.render(
            dissARef.current,
            eased,
            COLORS.white,
            heroPose.x,
            heroPose.y,
            vw,
            vh,
            st.reducedMotion,
          );
        } else if (T > 2 && T <= 2.35) {
          const eased = easeInOutCubic(seg(T, 2, 2.35));
          dissARendererRef.current.render(
            dissARef.current,
            eased,
            COLORS.dark,
            orbitPose.x,
            orbitPose.y,
            vw,
            vh,
            st.reducedMotion,
          );
        } else {
          dissARendererRef.current.render(dissARef.current, 0, COLORS.white, 0, 0, vw, vh, st.reducedMotion);
        }
      }

      // 6. Carousel glow pool
      const carVisible = T > 2.3 && T < 8.5;
      const k = Math.min(Math.floor(Math.max(T - 3, 0)), 4);
      const frac = T >= 8 ? 0 : Math.max(0, T - 3 - k);
      const pos = T >= 8 ? 5 : T < 3 ? 0 : k + easeOutQuart(frac);

      if (glowRef.current) {
        const glowOp = seg(T, 2.5, 3) * (1 - seg(T, 8, 8.3));
        if (!carVisible || glowOp <= 0) {
          glowRef.current.style.visibility = 'hidden';
        } else {
          glowRef.current.style.visibility = 'visible';
          const i0 = clamp(Math.floor(pos), 0, 5);
          const i1 = clamp(Math.ceil(pos), 0, 5);
          const glowCol = mixHex(FLAVOURS[i0].glow, FLAVOURS[i1].glow, pos - i0);
          const gw = 1.25 * carPose.h;
          const gh = 0.3 * carPose.h;
          const gy = carPose.y + 0.47 * carPose.h;
          glowRef.current.style.width = `${gw.toFixed(1)}px`;
          glowRef.current.style.height = `${gh.toFixed(1)}px`;
          glowRef.current.style.left = `${(carPose.x - gw / 2).toFixed(1)}px`;
          glowRef.current.style.top = `${(gy - gh / 2).toFixed(1)}px`;
          glowRef.current.style.background = `radial-gradient(closest-side, ${glowCol}, transparent)`;
          glowRef.current.style.filter = `blur(${(18 * U).toFixed(2)}px)`;
          glowRef.current.style.opacity = glowOp.toFixed(4);
        }
      }

      // 7, 9, 10. Orbit ring, Orbit UI, Chunks (visible only 1 < T < 2.35)
      const orbitVisible = T > 1 && T < 2.35;
      const orbitFade = 1 - seg(T, 2, 2.2);
      const r = mobile ? orbitPose.h * 0.66 : orbitPose.h * 0.64;

      if (orbitBackRef.current && orbitCircleRef.current) {
        if (!orbitVisible || orbitFade <= 0) {
          orbitBackRef.current.style.visibility = 'hidden';
        } else {
          orbitBackRef.current.style.visibility = 'visible';
          const svgSize = r * 2 + 4;
          orbitBackRef.current.setAttribute('width', `${svgSize.toFixed(1)}`);
          orbitBackRef.current.setAttribute('height', `${svgSize.toFixed(1)}`);
          orbitBackRef.current.style.left = `${(orbitPose.x - svgSize / 2).toFixed(1)}px`;
          orbitBackRef.current.style.top = `${(orbitPose.y - svgSize / 2).toFixed(1)}px`;
          orbitCircleRef.current.setAttribute('cx', `${(r + 2).toFixed(1)}`);
          orbitCircleRef.current.setAttribute('cy', `${(r + 2).toFixed(1)}`);
          orbitCircleRef.current.setAttribute('r', `${r.toFixed(1)}`);
          const ringOp = easeOutCubic(seg(T, 1.1, 1.4)) * orbitFade;
          orbitBackRef.current.style.opacity = ringOp.toFixed(4);
        }
      }

      if (orbitRef.current) {
        if (!orbitVisible || orbitFade <= 0) {
          orbitRef.current.style.visibility = 'hidden';
        } else {
          orbitRef.current.style.visibility = 'visible';
          orbitRef.current.style.opacity = orbitFade.toFixed(4);

          const titleFontSize = Math.max(20, 36 * U);
          const titleTop = mobile ? orbitPose.y + r + 0.78 * r : orbitPose.y + r + 58 * U;
          if (orbitTitleRef.current) {
            orbitTitleRef.current.style.top = `${titleTop.toFixed(1)}px`;
            orbitTitleRef.current.style.fontSize = `${titleFontSize.toFixed(1)}px`;
            applyReveal(orbitTitleRef.current, seg(T, 1.05, 1.5), 14, 10, maxU, true);
          }

          if (orbitSubRef.current) {
            const subTop = titleTop + titleFontSize + 10 * maxU;
            orbitSubRef.current.style.top = `${subTop.toFixed(1)}px`;
            orbitSubRef.current.style.fontSize = `${Math.max(17, 30 * U).toFixed(1)}px`;
            applyReveal(orbitSubRef.current, seg(T, 1.12, 1.55), 14, 8, maxU, true);
          }

          for (let i = 0; i < CALLOUTS.length; i++) {
            const el = calloutRefs.current[i];
            if (!el) continue;
            const c = CALLOUTS[i];
            const [rx, ry] = mobile ? c.mobilePos : c.desktopPos;
            const ax = orbitPose.x + rx * r;
            const ay = orbitPose.y + ry * r;
            const cp = seg(T, 1.22 + 0.12 * i, 1.48 + 0.12 * i);
            const e = easeOutCubic(cp);
            el.style.opacity = e.toFixed(4);
            const b = (1 - e) * 6;
            el.style.filter = b > 0.05 ? `blur(${b.toFixed(2)}px)` : 'none';

            if (mobile) {
              el.style.fontSize = `${(15 * uM).toFixed(1)}px`;
              const w = el.offsetWidth || 120;
              const clampedX = clamp(ax, 8 + w / 2, vw - 8 - w / 2);
              el.style.left = `${clampedX.toFixed(1)}px`;
              el.style.top = `${ay.toFixed(1)}px`;
              el.style.transform = 'translate(-50%, -50%)';
            } else {
              el.style.fontSize = `${Math.max(15, 24 * U).toFixed(1)}px`;
              el.style.left = `${ax.toFixed(1)}px`;
              el.style.top = `${ay.toFixed(1)}px`;
              el.style.transform = c.dotAfter ? 'translate(-100%, -50%)' : 'translate(0%, -50%)';
            }
          }
        }
      }

      if (chunksWrapRef.current) {
        if (!orbitVisible || orbitFade <= 0) {
          chunksWrapRef.current.style.visibility = 'hidden';
        } else {
          chunksWrapRef.current.style.visibility = 'visible';
          chunksWrapRef.current.style.opacity = orbitFade.toFixed(4);
          const dw = mobile ? 54 * uM : 78 * U;
          for (let i = 0; i < CHUNKS.length; i++) {
            const el = chunkRefs.current[i];
            if (!el) continue;
            const ch = CHUNKS[i];
            const [cx, cy, cw, chh] = ch.crop;
            const dh = dw * (chh / cw);
            const scale = dw / cw;
            const px = orbitPose.x + ch.pos[0] * r - dw / 2;
            const py = orbitPose.y + ch.pos[1] * r - dh / 2;

            el.style.width = `${dw.toFixed(1)}px`;
            el.style.height = `${dh.toFixed(1)}px`;
            el.style.left = `${px.toFixed(1)}px`;
            el.style.top = `${py.toFixed(1)}px`;
            el.style.backgroundSize = `${(2048 * scale).toFixed(1)}px ${(2048 * scale).toFixed(1)}px`;
            el.style.backgroundPosition = `${(-cx * scale).toFixed(1)}px ${(-cy * scale).toFixed(1)}px`;

            const p = seg(T, 1.12 + 0.05 * i, 1.35 + 0.05 * i);
            const popScale = lerp(0.6, 1, easeOutBack(p, 1.6));
            el.style.opacity = easeOutCubic(p).toFixed(4);
            const bobY = st.reducedMotion ? 0 : Math.sin(2.1 * tSec + 1.7 * i) * 4 * maxU;
            const rot = ch.rot + (st.reducedMotion ? 0 : Math.sin(1.6 * tSec + i) * 4);
            el.style.transform = `translate3d(0, ${bobY.toFixed(2)}px, 0) scale(${popScale.toFixed(4)}) rotate(${rot.toFixed(2)}deg)`;
          }
        }
      }

      // 8. Three.js 3D jars
      jarSceneRef.current?.update(T, vw, vh);

      // 11. Dissolve B (over jars: cream 8..8.45)
      if (dissBRef.current) {
        if (T > 8 && T <= 8.45) {
          const eased = easeInOutCubic(seg(T, 8, 8.45));
          dissBRendererRef.current.render(
            dissBRef.current,
            eased,
            COLORS.story,
            carPose.x,
            carPose.y,
            vw,
            vh,
            st.reducedMotion,
          );
        } else {
          dissBRendererRef.current.render(dissBRef.current, 0, COLORS.story, 0, 0, vw, vh, st.reducedMotion);
        }
      }

      // 12. Carousel UI
      if (carRef.current) {
        if (!carVisible) {
          carRef.current.style.visibility = 'hidden';
        } else {
          carRef.current.style.visibility = 'visible';
          const fadeOut = 1 - seg(T, 8, 8.25);

          const cTitleTop = (mobile ? 0.08 : 0.075) * vh;
          const cTitleFs = Math.max(20, 36 * U);
          if (carTitleRef.current) {
            carTitleRef.current.style.top = `${cTitleTop.toFixed(1)}px`;
            carTitleRef.current.style.fontSize = `${cTitleFs.toFixed(1)}px`;
            applyReveal(carTitleRef.current, seg(T, 2.55, 2.95) * fadeOut, 14, 6, maxU, true);
          }

          if (carSubRef.current) {
            const cSubTop = cTitleTop + cTitleFs + 12 * maxU;
            carSubRef.current.style.top = `${cSubTop.toFixed(1)}px`;
            carSubRef.current.style.fontSize = `${Math.max(16, 25 * U).toFixed(1)}px`;
            applyReveal(carSubRef.current, seg(T, 2.6, 3) * fadeOut, 14, 0, maxU, true);
          }

          const activeIdx = clamp(Math.round(pos), 0, 5);
          if (activeIdx !== st.lastFlavourShown) {
            st.lastFlavourShown = activeIdx;
            setActiveFlavourIdx(activeIdx);
          }

          const nameOp = seg(T, 2.65, 3) * fadeOut * (1 - Math.sin(Math.PI * frac));
          const nameTop = carPose.y + carPose.h * 0.5 + (mobile ? 34 : 46 * Math.max(U, 0.55));
          const nameFs = Math.max(24, 38 * U);
          const descFs = Math.max(12, 15 * U);

          if (carFlavourWrapRef.current) {
            carFlavourWrapRef.current.style.top = `${nameTop.toFixed(1)}px`;
            carFlavourWrapRef.current.style.opacity = nameOp.toFixed(4);
            carFlavourWrapRef.current.style.transform = `translateX(-50%) translate3d(0, ${((1 - nameOp) * 10).toFixed(2)}px, 0)`;
          }
          if (carNameRef.current) {
            carNameRef.current.style.fontSize = `${nameFs.toFixed(1)}px`;
            carNameRef.current.style.color = FLAVOURS[activeIdx].ink;
          }
          if (carDescRef.current) {
            carDescRef.current.style.fontSize = `${descFs.toFixed(1)}px`;
            carDescRef.current.style.marginTop = `${(10 * maxU).toFixed(1)}px`;
          }

          if (carControlsRef.current) {
            const descHeight = carDescRef.current ? carDescRef.current.offsetHeight : descFs * 1.3;
            const nameHeight = carNameRef.current ? carNameRef.current.offsetHeight : nameFs * 1.15;
            const ctrlTop = nameTop + nameHeight + 10 * maxU + descHeight + 22 * maxU;
            carControlsRef.current.style.top = `${ctrlTop.toFixed(1)}px`;
            carControlsRef.current.style.gap = mobile ? '22vw' : `${(110 * U).toFixed(1)}px`;
            carControlsRef.current.style.pointerEvents = T >= 3 && T <= 8 ? 'auto' : 'none';
            applyReveal(carControlsRef.current, seg(T, 2.7, 3.05) * fadeOut, 14, 0, maxU, true);
          }
        }
      }

      // 13. Story UI
      if (storyUIRef.current) {
        if (!storyVisible) {
          storyUIRef.current.style.visibility = 'hidden';
        } else {
          storyUIRef.current.style.visibility = 'visible';
          applyReveal(storyTitleRef.current, seg(T, 8.55, 8.8), 0, 10, maxU, false);
          for (let i = 0; i < 8; i++) {
            const el = storyStepRefs.current[i];
            const startT = Math.min(8.6 + 0.035 * i, 8.82);
            const endT = Math.min(8.8 + 0.03 * i, 9.0);
            const p = seg(T, startT, endT);
            applyReveal(el, p, 16, 0, maxU, false);
          }
        }
      }

      // 14. Nav
      if (navRef.current) {
        const navOp = 1 - seg(T, 0, 0.3);
        if (navOp <= 0.001) {
          navRef.current.style.visibility = 'hidden';
          navRef.current.style.pointerEvents = 'none';
        } else {
          navRef.current.style.visibility = 'visible';
          navRef.current.style.pointerEvents = 'auto';
          navRef.current.style.opacity = navOp.toFixed(4);
        }
      }

      // 15. Hint
      if (hintRef.current) {
        const hintOp = T > 0 ? 0 : 0.6 * (1 - seg(st.heroP, 0, 0.06));
        if (hintOp <= 0.001) {
          hintRef.current.style.visibility = 'hidden';
        } else {
          hintRef.current.style.visibility = 'visible';
          hintRef.current.style.opacity = hintOp.toFixed(4);
        }
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(rafId);
      mq.removeEventListener('change', onMqChange);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('wheel', onWheel);
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('keydown', onKeyDown);
      pipeline.destroy();
      jarScene?.destroy();
    };
  }, [stepState]);

  const activeFlavour = FLAVOURS[activeFlavourIdx];
  const basketCount = basket.reduce((sum, item) => sum + item.qty, 0);
  const basketTotal = basket.reduce((sum, item) => sum + item.price * item.qty, 0);

  return (
    <div id="stage" className="fixed inset-0 overflow-hidden" style={{ color: COLORS.ink }}>
      {/* 1. #bg */}
      <div
        id="bg"
        ref={bgRef}
        className="absolute inset-0 pointer-events-none"
        style={{ backgroundColor: COLORS.hero }}
      />

      {/* 2. #heroImg (K1 poster under hero canvas until first video frame cached) */}
      <img
        id="heroImg"
        ref={heroImgRef}
        src={ASSETS.heroPoster}
        alt="SERI POT whole coconut floating"
        crossOrigin="anonymous"
        referrerPolicy="no-referrer"
        className="absolute inset-0 w-full h-full object-cover pointer-events-none"
        style={{ visibility: firstFrameReady ? 'hidden' : 'visible' }}
      />

      {/* 3. #heroCv */}
      <canvas
        id="heroCv"
        ref={heroCvRef}
        className="absolute inset-0 w-full h-full pointer-events-none"
      />

      {/* 4. #story */}
      <div
        id="story"
        ref={storyWrapRef}
        className="absolute inset-0 pointer-events-none"
        style={{ visibility: 'hidden' }}
      >
        <video
          id="storyVid"
          ref={storyVidRef}
          muted
          loop
          playsInline
          crossOrigin="anonymous"
          className="story-vid-el"
          style={{ opacity: 0 }}
        />
      </div>

      {/* 5. #dissA */}
      <canvas
        id="dissA"
        ref={dissARef}
        className="absolute inset-0 w-full h-full pointer-events-none"
        style={{ visibility: 'hidden' }}
      />

      {/* 6. #glow */}
      <div
        id="glow"
        ref={glowRef}
        className="absolute pointer-events-none rounded-full"
        style={{ mixBlendMode: 'screen', visibility: 'hidden' }}
      />

      {/* 7. #orbitBack */}
      <svg
        id="orbitBack"
        ref={orbitBackRef}
        className="absolute pointer-events-none overflow-visible"
        style={{ visibility: 'hidden' }}
      >
        <circle
          ref={orbitCircleRef}
          fill="none"
          stroke={COLORS.ink}
          strokeOpacity="0.38"
          strokeWidth="1.3"
          strokeDasharray="1.2 6.5"
          strokeLinecap="round"
        />
      </svg>

      {/* 8. #gl */}
      <canvas
        id="gl"
        ref={glRef}
        className="absolute inset-0 w-full h-full pointer-events-none"
        style={{ visibility: 'hidden' }}
      />

      {/* 9. #orbit */}
      <div
        id="orbit"
        ref={orbitRef}
        className="absolute inset-0 pointer-events-none"
        style={{ visibility: 'hidden' }}
      >
        <div
          ref={orbitTitleRef}
          className="absolute left-1/2 whitespace-nowrap font-serif-kalapa leading-none"
          style={{ color: COLORS.ink, opacity: 0 }}
        >
          {lang === 'EN' ? 'COCONUT KAYA' : 'SERIKAYA KELAPA'}
        </div>
        <div
          ref={orbitSubRef}
          className="absolute left-1/2 whitespace-nowrap font-script-kalapa leading-none"
          style={{ color: COLORS.ink, opacity: 0 }}
        >
          {lang === 'EN' ? 'stirred for four slow hours' : 'diaduk perlahan empat jam'}
        </div>
        {CALLOUTS.map((c, i) => (
          <div
            key={c.text}
            ref={(el) => {
              calloutRefs.current[i] = el;
            }}
            className="absolute whitespace-nowrap font-script-kalapa leading-none"
            style={{ color: COLORS.ink, opacity: 0 }}
          >
            {!c.dotAfter && <b className="callout-dot" />}
            <span>{lang === 'EN' ? c.text : c.textId}</span>
            {c.dotAfter && <b className="callout-dot" />}
          </div>
        ))}
      </div>

      {/* 10. #chunks */}
      <div
        id="chunks"
        ref={chunksWrapRef}
        className="absolute inset-0 pointer-events-none"
        style={{ visibility: 'hidden' }}
      >
        {CHUNKS.map((ch, i) => (
          <div
            key={i}
            ref={(el) => {
              chunkRefs.current[i] = el;
            }}
            className="absolute bg-no-repeat"
            style={{
              backgroundImage: `url("${ASSETS.chunkSheet}")`,
              opacity: 0,
            }}
          />
        ))}
      </div>

      {/* 11. #dissB */}
      <canvas
        id="dissB"
        ref={dissBRef}
        className="absolute inset-0 w-full h-full pointer-events-none"
        style={{ visibility: 'hidden' }}
      />

      {/* 12. #car */}
      <div
        id="car"
        ref={carRef}
        className="absolute inset-0 pointer-events-none"
        style={{ color: COLORS.cream, visibility: 'hidden' }}
      >
        <div
          ref={carTitleRef}
          className="absolute left-1/2 whitespace-nowrap font-serif-kalapa leading-none"
          style={{ opacity: 0 }}
        >
          {lang === 'EN' ? 'MADE BY THE SPOON' : 'DIRACIK SESENDOK DEMI SESENDOK'}
        </div>
        <div
          ref={carSubRef}
          className="absolute left-1/2 whitespace-nowrap font-script-kalapa leading-none"
          style={{ opacity: 0 }}
        >
          {lang === 'EN' ? 'one clay pot at a time' : 'satu periuk tanah liat setiap waktu'}
        </div>

        <div
          ref={carFlavourWrapRef}
          className="absolute left-1/2 flex flex-col items-center"
          style={{ opacity: 0 }}
        >
          <div
            ref={carNameRef}
            className="whitespace-nowrap font-script-kalapa leading-[1.15]"
            style={{ color: activeFlavour.ink }}
          >
            {activeFlavour.name}
          </div>
          <div
            ref={carDescRef}
            className="font-sans-kalapa text-center leading-[1.3] car-desc-el"
            style={{ color: 'rgba(243,238,230,0.88)' }}
          >
            {lang === 'EN' ? activeFlavour.desc : activeFlavour.descId}
          </div>
        </div>

        <div
          ref={carControlsRef}
          className="absolute left-1/2 flex items-center"
          style={{ opacity: 0 }}
        >
          <button
            type="button"
            aria-label="Previous flavour"
            onClick={() => {
              if (stateRef.current.T === stateRef.current.Tt && stateRef.current.T > 3 && stateRef.current.T <= 8) {
                stepState(-1, true);
              }
            }}
            className="flex items-center justify-center rounded-full bg-transparent cursor-pointer transition-opacity hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F3EEE6]"
            style={{
              width: 'max(32px, calc(40 * var(--u)))',
              height: 'max(32px, calc(40 * var(--u)))',
              border: '1.2px solid rgba(243,238,230,0.75)',
            }}
          >
            <svg viewBox="0 0 16 16" fill="none" className="w-[40%] h-[40%]">
              <path
                d="M10 3 5 8l5 5"
                stroke={COLORS.cream}
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>

          <button
            type="button"
            onClick={() => handleAddToBasket(activeFlavourIdx)}
            className="font-sans-kalapa font-semibold whitespace-nowrap shrink-0 rounded-full cursor-pointer transition-transform active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F3EEE6]"
            style={{
              fontSize: 'max(12px, calc(14 * var(--u)))',
              padding: 'calc(13 * var(--u)) calc(26 * var(--u))',
              minHeight: '32px',
              backgroundColor: COLORS.cream,
              color: COLORS.pillText,
            }}
          >
            {lang === 'EN' ? 'Add to basket' : 'Tambah ke keranjang'}
          </button>

          <button
            type="button"
            aria-label="Next flavour"
            onClick={() => {
              if (stateRef.current.T === stateRef.current.Tt && stateRef.current.T >= 3 && stateRef.current.T < 8) {
                stepState(1, true);
              }
            }}
            className="flex items-center justify-center rounded-full bg-transparent cursor-pointer transition-opacity hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F3EEE6]"
            style={{
              width: 'max(32px, calc(40 * var(--u)))',
              height: 'max(32px, calc(40 * var(--u)))',
              border: '1.2px solid rgba(243,238,230,0.75)',
            }}
          >
            <svg viewBox="0 0 16 16" fill="none" className="w-[40%] h-[40%]">
              <path
                d="m6 3 5 5-5 5"
                stroke={COLORS.cream}
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>
      </div>

      {/* 13. #storyUI */}
      <div
        id="storyUI"
        ref={storyUIRef}
        className="absolute inset-0 pointer-events-none"
        style={{ visibility: 'hidden' }}
      >
        <div
          id="storyText"
          ref={storyTextRef}
          className="absolute story-text-col"
        >
          <div
            ref={storyTitleRef}
            className="font-serif-kalapa leading-[1.12]"
            style={{
              fontSize: 'max(22px, calc(40 * var(--u)))',
              color: COLORS.ink,
              opacity: 0,
            }}
          >
            {lang === 'EN' ? (
              <>
                FROM A HAWKER
                <br />
                STALL
              </>
            ) : (
              <>
                DARI KEDAI
                <br />
                KOPI TRADISIONAL
              </>
            )}
          </div>

          <div
            ref={(el) => {
              storyStepRefs.current[0] = el;
            }}
            className="font-script-kalapa leading-none"
            style={{
              fontSize: 'max(18px, calc(31 * var(--u)))',
              marginTop: 'calc(10 * var(--u))',
              color: COLORS.ink,
              opacity: 0,
            }}
          >
            {lang === 'EN' ? 'to your weekend table' : 'menuju meja akhir pekanmu'}
          </div>

          <p
            ref={(el) => {
              storyStepRefs.current[1] = el;
            }}
            className="font-sans-kalapa leading-[1.6] story-para"
            style={{
              fontSize: 'max(13px, calc(16 * var(--u)))',
              color: COLORS.bodyBrown,
              marginTop: 'calc(22 * var(--u))',
              opacity: 0,
            }}
          >
            {lang === 'EN'
              ? 'A traditional recipe, passed down through generations. Made with simple, natural ingredients, for a rich, creamy taste that brings people together.'
              : 'Resep turun-temurun yang diwariskan lintas generasi. Dibuat dari bahan alami sederhana untuk cita rasa lembut dan kaya yang menyatukan semua orang.'}
          </p>

          <hr
            ref={(el) => {
              storyStepRefs.current[2] = el;
            }}
            className="border-0 h-[1px]"
            style={{
              backgroundColor: 'rgba(81,55,43,0.18)',
              margin: 'calc(30 * var(--u)) 0 calc(26 * var(--u))',
              opacity: 0,
            }}
          />

          <div className="grid grid-cols-3">
            <div
              ref={(el) => {
                storyStepRefs.current[3] = el;
              }}
              style={{ opacity: 0 }}
            >
              <div
                className="font-serif-kalapa leading-none tabular-nums"
                style={{ fontSize: 'max(28px, calc(48 * var(--u)))', color: COLORS.ink, paddingLeft: 0 }}
              >
                5
              </div>
              <div
                className="font-sans-kalapa"
                style={{
                  fontSize: 'max(12px, calc(15 * var(--u)))',
                  color: COLORS.bodyBrown,
                  marginTop: 'calc(4 * var(--u))',
                }}
              >
                {lang === 'EN' ? 'ingredients' : 'bahan alami'}
              </div>
            </div>

            <div
              ref={(el) => {
                storyStepRefs.current[4] = el;
              }}
              style={{ opacity: 0 }}
            >
              <div
                className="font-serif-kalapa leading-none tabular-nums"
                style={{ fontSize: 'max(28px, calc(48 * var(--u)))', color: COLORS.ink, paddingLeft: 0 }}
              >
                30
              </div>
              <div
                className="font-sans-kalapa"
                style={{
                  fontSize: 'max(12px, calc(15 * var(--u)))',
                  color: COLORS.bodyBrown,
                  marginTop: 'calc(4 * var(--u))',
                }}
              >
                {lang === 'EN' ? 'jars a batch' : 'toples per masak'}
              </div>
            </div>

            <div
              ref={(el) => {
                storyStepRefs.current[5] = el;
              }}
              style={{ opacity: 0 }}
            >
              <div
                className="font-serif-kalapa leading-none tabular-nums"
                style={{ fontSize: 'max(28px, calc(48 * var(--u)))', color: COLORS.ink, paddingLeft: 0 }}
              >
                250g
              </div>
              <div
                className="font-sans-kalapa"
                style={{
                  fontSize: 'max(12px, calc(15 * var(--u)))',
                  color: COLORS.bodyBrown,
                  marginTop: 'calc(4 * var(--u))',
                }}
              >
                {lang === 'EN' ? 'every jar' : 'setiap toples'}
              </div>
            </div>
          </div>

          <button
            type="button"
            ref={(el) => {
              storyStepRefs.current[6] = el;
            }}
            onClick={() => {
              if (basketCount > 0) {
                setBasketOpen(true);
              } else {
                jumpToState(3);
              }
            }}
            className="pointer-events-auto font-sans-kalapa font-semibold whitespace-nowrap shrink-0 rounded-full cursor-pointer transition-transform active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#51372B]"
            style={{
              backgroundColor: COLORS.ink,
              color: COLORS.cream,
              fontSize: 'max(12px, calc(14 * var(--u)))',
              padding: 'calc(13 * var(--u)) calc(26 * var(--u))',
              minHeight: '32px',
              marginTop: 'calc(34 * var(--u))',
              opacity: 0,
            }}
          >
            {lang === 'EN' ? 'Shop now' : 'Belanja sekarang'}
          </button>

          <div
            ref={(el) => {
              storyStepRefs.current[7] = el;
            }}
            className="pointer-events-auto font-sans-kalapa flex flex-wrap items-center gap-x-2 gap-y-1"
            style={{
              fontSize: 'max(11px, calc(13 * var(--u)))',
              color: COLORS.bodyBrown,
              marginTop: 'calc(20 * var(--u))',
              opacity: 0,
            }}
          >
            <span>
              {lang === 'EN' ? 'This site was made by Ahanaf Ahamad' : 'Situs ini dibuat oleh Ahanaf Ahamad'}
            </span>
            <span aria-hidden="true">·</span>
            <a
              href="https://github.com/ahanaf-ahamad"
              target="_blank"
              rel="noopener noreferrer"
              className="underline underline-offset-4 transition-opacity hover:opacity-75 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#51372B]"
              style={{ color: COLORS.ink }}
            >
              github.com/ahanaf-ahamad
            </a>
          </div>
        </div>
      </div>

      {/* 14. #nav */}
      <nav
        id="nav"
        ref={navRef}
        className="absolute top-0 left-0 right-0 pointer-events-auto"
        style={{ height: 'calc(110 * var(--u))', color: COLORS.ink }}
      >
        <button
          type="button"
          onClick={() => setLang((l) => (l === 'EN' ? 'ID' : 'EN'))}
          className="absolute font-sans-kalapa font-medium bg-transparent border-0 cursor-pointer whitespace-nowrap"
          style={{
            top: 'calc(34 * var(--u))',
            left: 'calc(42 * var(--u))',
            fontSize: 'max(11px, calc(12 * var(--u)))',
            letterSpacing: '0.14em',
            color: COLORS.ink,
          }}
        >
          <span style={{ opacity: lang === 'EN' ? 1 : 0.45 }}>EN</span>
          {' / '}
          <span style={{ opacity: lang === 'ID' ? 1 : 0.45 }}>ID</span>
        </button>

        <div
          className="absolute left-1/2 -translate-x-1/2 flex flex-col items-center pointer-events-none"
          style={{ top: 'calc(16 * var(--u))' }}
        >
          <svg
            viewBox="0 0 40 30"
            fill="none"
            stroke={COLORS.ink}
            strokeWidth="1.3"
            strokeLinecap="round"
            style={{
              width: 'max(24px, calc(34 * var(--u)))',
              marginBottom: 'calc(4 * var(--u))',
            }}
          >
            <path d="M6 27 C14 21 22 13 33 4" />
            <path d="M12 22 C8 18 7 14 9 10" />
            <path d="M12 22 C17 24 22 23 26 20" />
            <path d="M17 17 C13 13 12 9 14 5" />
            <path d="M17 17 C22 19 27 18 31 15" />
            <path d="M22 12 C19 8 18 5 20 2" />
            <path d="M22 12 C27 14 31 13 35 10" />
            <path d="M27 8 C25 5 25 3 27 1" />
            <path d="M27 8 C31 9 34 8 37 6" />
          </svg>
          <div
            className="font-serif-kalapa leading-none whitespace-nowrap"
            style={{ fontSize: 'max(17px, calc(26 * var(--u)))', color: COLORS.ink }}
          >
            SERI POT
          </div>
        </div>

        <button
          type="button"
          onClick={() => setMenuOpen(true)}
          className="absolute flex items-center bg-transparent border-0 cursor-pointer font-sans-kalapa font-medium whitespace-nowrap"
          style={{
            top: 'calc(34 * var(--u))',
            right: 'calc(42 * var(--u))',
            gap: 'calc(12 * var(--u))',
            fontSize: 'max(11px, calc(12 * var(--u)))',
            letterSpacing: '0.14em',
            color: COLORS.ink,
          }}
        >
          <span>{lang === 'EN' ? 'MENU' : 'MENU'}</span>
          <i
            className="block"
            style={{
              width: 'max(16px, calc(20 * var(--u)))',
              height: 'max(6px, calc(7 * var(--u)))',
              borderTop: `1.4px solid ${COLORS.ink}`,
              borderBottom: `1.4px solid ${COLORS.ink}`,
            }}
          />
        </button>
      </nav>

      {/* 15. #hint */}
      <div
        id="hint"
        ref={hintRef}
        className="absolute left-1/2 -translate-x-1/2 font-sans-kalapa font-medium pointer-events-none whitespace-nowrap"
        style={{
          bottom: 'calc(26 * var(--u))',
          fontSize: 'max(10px, calc(11 * var(--u)))',
          letterSpacing: '0.24em',
          color: COLORS.ink,
          opacity: 0.6,
        }}
      >
        {lang === 'EN' ? 'SCROLL' : 'GULIR'}
      </div>

      {/* Added to basket subtle feedback */}
      {addedToast && (
        <div
          className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 px-5 py-2.5 rounded-full font-sans-kalapa text-xs font-medium pointer-events-auto flex items-center gap-3"
          style={{ backgroundColor: COLORS.cream, color: COLORS.pillText }}
        >
          <span>
            {addedToast} {lang === 'EN' ? 'added to basket' : 'ditambahkan ke keranjang'} ({basketCount})
          </span>
          <button
            type="button"
            onClick={() => setBasketOpen(true)}
            className="underline font-semibold cursor-pointer bg-transparent border-0"
            style={{ color: COLORS.ink }}
          >
            {lang === 'EN' ? 'View' : 'Lihat'}
          </button>
        </div>
      )}

      {/* Navigation Menu Drawer (opens on MENU click) */}
      {menuOpen && (
        <div
          className="fixed inset-0 z-50 flex flex-col justify-between p-8 md:p-14 pointer-events-auto"
          style={{ backgroundColor: COLORS.orbit, color: COLORS.ink }}
        >
          <div className="flex items-center justify-between">
            <span className="font-serif-kalapa text-xl tracking-[0.2em]">SERI POT</span>
            <div className="flex items-center gap-6">
              {basketCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    setBasketOpen(true);
                  }}
                  className="font-sans-kalapa text-xs font-medium tracking-[0.14em] uppercase cursor-pointer bg-transparent border-0"
                  style={{ color: COLORS.ink }}
                >
                  {lang === 'EN' ? `BASKET (${basketCount})` : `KERANJANG (${basketCount})`}
                </button>
              )}
              <button
                type="button"
                onClick={() => setMenuOpen(false)}
                className="font-sans-kalapa text-xs font-medium tracking-[0.14em] uppercase cursor-pointer bg-transparent border-0"
                style={{ color: COLORS.ink }}
              >
                {lang === 'EN' ? 'CLOSE' : 'TUTUP'}
              </button>
            </div>
          </div>

          <div className="flex flex-col gap-5 max-w-xl">
            {[
              { label: lang === 'EN' ? '01. The Coconut Pour' : '01. Tuangan Kelapa', target: 0 },
              { label: lang === 'EN' ? '02. Craft & Ingredients' : '02. Racikan & Bahan', target: 2 },
              { label: lang === 'EN' ? '03. Six Flavours' : '03. Enam Rasa', target: 3 },
              { label: lang === 'EN' ? '04. Hawker Heritage' : '04. Kisah Kami', target: 9 },
            ].map((item) => (
              <button
                key={item.target}
                type="button"
                onClick={() => jumpToState(item.target)}
                className="text-left font-serif-kalapa text-3xl md:text-5xl cursor-pointer bg-transparent border-0 transition-opacity hover:opacity-65"
                style={{ color: COLORS.ink, paddingLeft: 0 }}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div
            className="font-sans-kalapa text-xs tracking-[0.12em] uppercase flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2"
            style={{ color: COLORS.bodyBrown }}
          >
            <span>
              {lang === 'EN' ? 'Small-batch artisanal coconut kaya · 250g glass jars' : 'Serikaya kelapa rumahan · Toples kaca 250g'}
            </span>
            <span className="normal-case tracking-normal flex items-center gap-2">
              <span>{lang === 'EN' ? 'Made by Ahanaf Ahamad' : 'Dibuat oleh Ahanaf Ahamad'}</span>
              <span aria-hidden="true">·</span>
              <a
                href="https://github.com/ahanaf-ahamad"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4 transition-opacity hover:opacity-75"
                style={{ color: COLORS.ink }}
              >
                github.com/ahanaf-ahamad
              </a>
            </span>
          </div>
        </div>
      )}

      {/* Basket Drawer */}
      {basketOpen && (
        <div className="fixed inset-0 z-50 flex justify-end pointer-events-auto bg-black/45">
          <div
            className="w-full max-w-md h-full p-8 flex flex-col justify-between"
            style={{ backgroundColor: COLORS.white, color: COLORS.ink }}
          >
            <div>
              <div className="flex items-center justify-between pb-5 border-b border-[#51372B]/15">
                <h2 className="font-serif-kalapa text-2xl" style={{ paddingLeft: 0 }}>
                  {lang === 'EN' ? 'YOUR BASKET' : 'KERANJANG'}
                </h2>
                <button
                  type="button"
                  onClick={() => setBasketOpen(false)}
                  className="font-sans-kalapa text-xs tracking-[0.14em] uppercase cursor-pointer bg-transparent border-0"
                  style={{ color: COLORS.ink }}
                >
                  {lang === 'EN' ? 'CLOSE' : 'TUTUP'}
                </button>
              </div>

              {basket.length === 0 ? (
                <p className="mt-8 font-sans-kalapa text-sm" style={{ color: COLORS.bodyBrown }}>
                  {lang === 'EN' ? 'Your basket is empty.' : 'Keranjang belanja masih kosong.'}
                </p>
              ) : (
                <div className="mt-6 flex flex-col gap-4">
                  {basket.map((item) => (
                    <div
                      key={item.key}
                      className="flex items-center justify-between py-3 border-b border-[#51372B]/10"
                    >
                      <div>
                        <div className="font-script-kalapa text-2xl leading-none">{item.name}</div>
                        <div className="font-sans-kalapa text-xs mt-1 tabular-nums" style={{ color: COLORS.bodyBrown }}>
                          250g · ${item.price}
                        </div>
                      </div>
                      <div className="flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() =>
                            setBasket((prev) =>
                              prev
                                .map((p) => (p.key === item.key ? { ...p, qty: p.qty - 1 } : p))
                                .filter((p) => p.qty > 0),
                            )
                          }
                          className="w-7 h-7 rounded-full border border-[#51372B]/30 flex items-center justify-center cursor-pointer bg-transparent"
                        >
                          −
                        </button>
                        <span className="font-sans-kalapa text-sm tabular-nums w-4 text-center">{item.qty}</span>
                        <button
                          type="button"
                          onClick={() =>
                            setBasket((prev) =>
                              prev.map((p) => (p.key === item.key ? { ...p, qty: p.qty + 1 } : p)),
                            )
                          }
                          className="w-7 h-7 rounded-full border border-[#51372B]/30 flex items-center justify-center cursor-pointer bg-transparent"
                        >
                          +
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {basket.length > 0 && (
              <div className="pt-5 border-t border-[#51372B]/15">
                <div className="flex items-center justify-between font-sans-kalapa text-sm mb-4">
                  <span>{lang === 'EN' ? 'Subtotal' : 'Subtotal'}</span>
                  <span className="font-semibold tabular-nums">${basketTotal}</span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setBasket([]);
                    setBasketOpen(false);
                    setAddedToast(lang === 'EN' ? 'Order placed' : 'Pesanan diterima');
                  }}
                  className="w-full py-3.5 rounded-full font-sans-kalapa text-sm font-semibold cursor-pointer"
                  style={{ backgroundColor: COLORS.ink, color: COLORS.cream }}
                >
                  {lang === 'EN' ? 'Place small-batch order' : 'Pesan sekarang'}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
