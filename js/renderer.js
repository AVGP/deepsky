import { ZOOM_LOD, getNetworkProfile } from './config.js';
import { ORBIT_RADII, getRelationKind } from './physics.js';
import { STATUS_META, formatCompactNumber, getInitials, hashString } from './utils.js';

const PLANET_PALETTES = [
  ['#8bf7ff', '#3a7bfd'],
  ['#ffa3eb', '#9b5cff'],
  ['#ffe38f', '#ff8b6b'],
  ['#8effcc', '#24b4a8'],
  ['#c9b6ff', '#5f67f2'],
  ['#ffd1f0', '#e35bb5'],
];

/**
 * Loads Bluesky avatar thumbnails lazily with bounded concurrency ONLY for
 * materialized individual star nodes, caching pre-clipped circular sprites.
 */
class AvatarSpriteCache {
  constructor(onReady) {
    this.onReady = onReady;
    this.sprites = new Map();
    this.fallbacks = new Map();
    this.queue = [];
    this.queuedUrls = new Set();
    this.loadingCount = 0;
  }

  getSprite(node) {
    if (node.avatar && this.sprites.has(node.avatar)) {
      return this.sprites.get(node.avatar);
    }
    if (node.avatar && !this.queuedUrls.has(node.avatar)) {
      this.queuedUrls.add(node.avatar);
      this.queue.push(node.avatar);
      this.#pump();
    }
    return this.#getFallbackPlanet(node);
  }

  #pump() {
    const { avatarConcurrency } = getNetworkProfile();
    while (this.loadingCount < avatarConcurrency && this.queue.length > 0) {
      const url = this.queue.shift();
      this.#loadUrl(url);
    }
  }

  #loadUrl(url) {
    this.loadingCount += 1;
    const img = new Image();
    img.decoding = 'async';
    // NOTE: Do NOT set crossOrigin on cdn.bsky.app images because the CDN omits ACAO headers.
    img.onload = () => {
      const size = 76;
      const off = document.createElement('canvas');
      off.width = size;
      off.height = size;
      const octx = off.getContext('2d');
      if (octx) {
        octx.beginPath();
        octx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
        octx.clip();
        octx.drawImage(img, 0, 0, size, size);
        this.sprites.set(url, off);
        this.onReady();
      }
      this.loadingCount = Math.max(0, this.loadingCount - 1);
      this.#pump();
    };
    img.onerror = () => {
      this.loadingCount = Math.max(0, this.loadingCount - 1);
      this.#pump();
    };
    img.src = url;
  }

  #getFallbackPlanet(node) {
    const key = node.did;
    if (this.fallbacks.has(key)) return this.fallbacks.get(key);

    const size = 76;
    const off = document.createElement('canvas');
    off.width = size;
    off.height = size;
    const ctx = off.getContext('2d');
    if (ctx) {
      const h = hashString(key);
      const [c1, c2] = PLANET_PALETTES[h % PLANET_PALETTES.length];
      const grad = ctx.createRadialGradient(size * 0.34, size * 0.3, 6, size / 2, size / 2, size / 2);
      grad.addColorStop(0, c1);
      grad.addColorStop(1, c2);

      ctx.beginPath();
      ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
      ctx.fillStyle = grad;
      ctx.fill();

      ctx.save();
      ctx.beginPath();
      ctx.ellipse(size * 0.34, size * 0.28, size * 0.17, size * 0.09, -0.45, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.26)';
      ctx.fill();
      ctx.restore();

      const initials = getInitials(node.displayName, node.handle);
      ctx.fillStyle = '#070b20';
      ctx.font = '800 24px ui-rounded, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(initials, size / 2, size / 2 + 2);
    }

    this.fallbacks.set(key, off);
    return off;
  }
}

export class SpaceRenderer {
  constructor(canvas, physics, callbacks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.physics = physics;
    this.callbacks = callbacks;

    this.width = 1;
    this.height = 1;
    this.dpr = 1;

    this.camera = {
      x: 0,
      y: 0,
      zoom: 1,
      targetX: 0,
      targetY: 0,
      targetZoom: 1,
    };

    this.selectedDid = null;
    this.hoveredDid = null;
    this.keyboardFocusIndex = -1;

    this.bgCanvas = document.createElement('canvas');
    this.twinkleStars = [];
    this.sprites = new AvatarSpriteCache(() => this.requestFrame());

    this.rafId = null;
    this.lastFrameTime = 0;
    this.elapsedSec = 0;
    this.lastViewportEmit = 0;
    this.dirty = true;

    this.activePointers = new Map();
    this.dragState = null;
    this.pinchStartDist = 0;
    this.pinchStartZoom = 1;

    this.#bindEvents();
    this.resize();
    this.startLoop();
  }

  setSelected(did) {
    this.selectedDid = did || null;
    if (did) {
      const idx = this.physics.nodes.findIndex((n) => n.did === did);
      if (idx >= 0) this.keyboardFocusIndex = idx;
    }
    this.requestFrame();
  }

  requestFrame() {
    this.dirty = true;
    if (!this.rafId) {
      this.lastFrameTime = performance.now();
      this.rafId = requestAnimationFrame((t) => this.#tick(t));
    }
  }

  startLoop() {
    this.requestFrame();
  }

  getViewportState() {
    const halfW = (this.width * 0.5) / this.camera.zoom;
    const halfH = (this.height * 0.5) / this.camera.zoom;
    return {
      zoom: this.camera.zoom,
      targetZoom: this.camera.targetZoom,
      x: this.camera.x,
      y: this.camera.y,
      minX: this.camera.x - halfW,
      maxX: this.camera.x + halfW,
      minY: this.camera.y - halfH,
      maxY: this.camera.y + halfH,
    };
  }

  resize() {
    const rect = this.canvas.parentElement?.getBoundingClientRect();
    const w = Math.max(1, Math.floor(rect?.width || window.innerWidth));
    const h = Math.max(1, Math.floor(rect?.height || window.innerHeight));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.width = w;
    this.height = h;
    this.dpr = dpr;

    this.canvas.width = Math.floor(w * dpr);
    this.canvas.height = Math.floor(h * dpr);

    this.#buildBackgroundSky();
    this.requestFrame();
  }

  #buildBackgroundSky() {
    this.bgCanvas.width = this.canvas.width;
    this.bgCanvas.height = this.canvas.height;
    const ctx = this.bgCanvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const w = this.width;
    const h = this.height;

    const baseGrad = ctx.createRadialGradient(w * 0.5, h * 0.45, 30, w * 0.5, h * 0.5, Math.max(w, h) * 0.78);
    baseGrad.addColorStop(0, '#0d1338');
    baseGrad.addColorStop(0.52, '#070a20');
    baseGrad.addColorStop(1, '#040611');
    ctx.fillStyle = baseGrad;
    ctx.fillRect(0, 0, w, h);

    const clouds = [
      { x: w * 0.2, y: h * 0.22, r: Math.max(w, h) * 0.34, color: 'rgba(86, 240, 255, 0.08)' },
      { x: w * 0.82, y: h * 0.76, r: Math.max(w, h) * 0.36, color: 'rgba(255, 126, 226, 0.08)' },
      { x: w * 0.72, y: h * 0.18, r: Math.max(w, h) * 0.25, color: 'rgba(130, 114, 255, 0.07)' },
    ];
    for (const c of clouds) {
      const g = ctx.createRadialGradient(c.x, c.y, 0, c.x, c.y, c.r);
      g.addColorStop(0, c.color);
      g.addColorStop(1, 'rgba(5, 7, 20, 0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
    }

    const starCount = Math.min(260, Math.max(95, Math.floor((w * h) / 4800)));
    const starColors = ['#ffffff', '#d8f6ff', '#ffeec2', '#ffd6f5', '#c8ffd4'];
    this.twinkleStars = [];

    let seed = 421337;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    for (let i = 0; i < starCount; i += 1) {
      const x = rand() * w;
      const y = rand() * h;
      const r = 0.55 + Math.pow(rand(), 2.8) * 1.9;
      const alpha = 0.25 + rand() * 0.65;
      const color = starColors[Math.floor(rand() * starColors.length)];

      ctx.globalAlpha = alpha;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();

      if (i < 26) {
        this.twinkleStars.push({
          x,
          y,
          r: 1.5 + rand() * 1.9,
          color,
          phase: rand() * Math.PI * 2,
          speed: 1.1 + rand() * 1.8,
          isSparkle: i < 10,
        });
      }
    }
    ctx.globalAlpha = 1;
  }

  screenToWorld(sx, sy) {
    return {
      x: (sx - this.width * 0.5) / this.camera.zoom + this.camera.x,
      y: (sy - this.height * 0.5) / this.camera.zoom + this.camera.y,
    };
  }

  worldToScreen(wx, wy) {
    return {
      x: (wx - this.camera.x) * this.camera.zoom + this.width * 0.5,
      y: (wy - this.camera.y) * this.camera.zoom + this.height * 0.5,
    };
  }

  zoomBy(factor, screenCenterX = this.width * 0.5, screenCenterY = this.height * 0.5) {
    const before = this.screenToWorld(screenCenterX, screenCenterY);
    const nextZoom = Math.min(2.6, Math.max(0.24, this.camera.targetZoom * factor));
    this.camera.targetZoom = nextZoom;

    const afterX = (screenCenterX - this.width * 0.5) / nextZoom + this.camera.targetX;
    const afterY = (screenCenterY - this.height * 0.5) / nextZoom + this.camera.targetY;
    this.camera.targetX += before.x - afterX;
    this.camera.targetY += before.y - afterY;
    this.requestFrame();
  }

  zoomToCluster(cluster, { panelOpen = false } = {}) {
    if (!cluster) return;
    const panelReserve = panelOpen && this.width > 780 ? 390 : 0;
    const zoom = Math.max(this.camera.targetZoom, ZOOM_LOD.CLUSTER_FOCUS_ZOOM);
    this.camera.targetZoom = Math.min(1.6, zoom);
    this.camera.targetX = cluster.x + (panelReserve * 0.44) / this.camera.targetZoom;
    this.camera.targetY = cluster.y;
    this.requestFrame();
  }

  fitToGraph({ panelOpen = false, instant = false } = {}) {
    const nodes = this.physics.nodes;
    if (!nodes.length) {
      this.camera.targetX = 0;
      this.camera.targetY = 0;
      this.camera.targetZoom = 1;
      if (instant) {
        this.camera.x = 0;
        this.camera.y = 0;
        this.camera.zoom = 1;
      }
      this.requestFrame();
      return;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const node of nodes) {
      const r = node.isCluster && node.unpacked ? node.unpackRadius : node.radius;
      const pad = r + 42;
      if (node.x - pad < minX) minX = node.x - pad;
      if (node.y - pad < minY) minY = node.y - pad;
      if (node.x + pad > maxX) maxX = node.x + pad;
      if (node.y + pad > maxY) maxY = node.y + pad;
    }

    const panelReserve = panelOpen && this.width > 780 ? 390 : 0;
    const availW = Math.max(240, this.width - panelReserve - 80);
    const availH = Math.max(240, this.height - 110);
    const spanW = Math.max(280, maxX - minX);
    const spanH = Math.max(280, maxY - minY);

    // Keep overview zoom cleanly below COLLAPSE_ZOOM when clusters exist so galaxy starts in Nebula Overview
    const maxOverviewZoom = this.physics.hasClusters() ? 0.72 : 1.2;
    const zoom = Math.min(maxOverviewZoom, Math.max(0.28, Math.min(availW / spanW, availH / spanH)));
    const centerX = (minX + maxX) * 0.5;
    const centerY = (minY + maxY) * 0.5;

    this.camera.targetZoom = zoom;
    this.camera.targetX = centerX + (panelReserve * 0.5) / zoom;
    this.camera.targetY = centerY;

    if (instant) {
      this.camera.zoom = this.camera.targetZoom;
      this.camera.x = this.camera.targetX;
      this.camera.y = this.camera.targetY;
    }

    this.requestFrame();
  }

  focusNode(node, { panelOpen = true } = {}) {
    if (!node) return;
    const panelReserve = panelOpen && this.width > 780 ? 390 : 0;
    const minZoom = node.clusterId ? ZOOM_LOD.CLUSTER_FOCUS_ZOOM : 0.74;
    const zoom = Math.min(1.35, Math.max(this.camera.targetZoom, minZoom));
    this.camera.targetZoom = zoom;

    const blendX = node.isRoot ? 0 : node.clusterId ? node.x : node.x * 0.72;
    const blendY = node.isRoot ? 0 : node.clusterId ? node.y : node.y * 0.72;
    this.camera.targetX = blendX + (panelReserve * 0.44) / zoom;
    this.camera.targetY = blendY;
    this.requestFrame();
  }

  hitTest(screenX, screenY, isTouch = false) {
    const world = this.screenToWorld(screenX, screenY);
    const extraHit = (isTouch ? 18 : 6) / this.camera.zoom;
    const nodes = this.physics.nodes;

    // Pass 1: individual stars take priority over clusters
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const node = nodes[i];
      if (node.isCluster) continue;
      const hitR = node.radius + extraHit;
      const dx = world.x - node.x;
      const dy = world.y - node.y;
      if (dx * dx + dy * dy <= hitR * hitR) {
        return node;
      }
    }

    // Pass 2: collapsed Nebula Cluster orbs (unpacked backdrops pass clicks through)
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const node = nodes[i];
      if (!node.isCluster || node.unpacked) continue;
      const hitR = node.radius + extraHit + 4;
      const dx = world.x - node.x;
      const dy = world.y - node.y;
      if (dx * dx + dy * dy <= hitR * hitR) {
        return node;
      }
    }

    return null;
  }

  #tick(now) {
    this.rafId = null;
    const dt = Math.min(0.05, Math.max(0.001, (now - this.lastFrameTime) / 1000));
    this.lastFrameTime = now;
    this.elapsedSec += dt;

    const camLerp = this.physics.reducedMotion ? 1 : Math.min(1, dt * 9);
    const camMoving =
      Math.abs(this.camera.targetX - this.camera.x) > 0.25 ||
      Math.abs(this.camera.targetY - this.camera.y) > 0.25 ||
      Math.abs(this.camera.targetZoom - this.camera.zoom) > 0.0015;

    if (camMoving) {
      this.camera.x += (this.camera.targetX - this.camera.x) * camLerp;
      this.camera.y += (this.camera.targetY - this.camera.y) * camLerp;
      this.camera.zoom += (this.camera.targetZoom - this.camera.zoom) * camLerp;
    } else {
      this.camera.x = this.camera.targetX;
      this.camera.y = this.camera.targetY;
      this.camera.zoom = this.camera.targetZoom;
    }

    const physicsMoved = this.physics.step(dt);
    const ambientMotion = !this.physics.motionPaused && !this.physics.reducedMotion;

    if (this.dirty || camMoving || physicsMoved || ambientMotion) {
      this.dirty = false;
      this.#draw();
    }

    // Emit throttled viewport updates for semantic zoom-to-unpack / zoom-out-to-collapse
    if (this.physics.hasClusters() && (camMoving || now - this.lastViewportEmit > 220)) {
      if (now - this.lastViewportEmit > 110) {
        this.lastViewportEmit = now;
        this.callbacks.onViewportChange?.(this.getViewportState());
      }
    }

    if (camMoving || this.physics.isActive() || ambientMotion) {
      this.rafId = requestAnimationFrame((t) => this.#tick(t));
    }
  }

  #draw() {
    const ctx = this.ctx;
    if (!ctx) return;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(this.bgCanvas, 0, 0);

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const animateTwinkle = !this.physics.motionPaused && !this.physics.reducedMotion;
    for (let i = 0; i < this.twinkleStars.length; i += 1) {
      const s = this.twinkleStars[i];
      const pulse = animateTwinkle
        ? 0.45 + 0.55 * Math.sin(this.elapsedSec * s.speed + s.phase)
        : 0.72;
      ctx.globalAlpha = pulse;
      ctx.fillStyle = s.color;
      if (s.isSparkle) {
        this.#drawFourPointStar(ctx, s.x, s.y, s.r * (1.2 + pulse * 0.5));
      } else {
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r * 0.75, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;

    const nodes = this.physics.nodes;
    if (!nodes.length) return;

    ctx.save();
    ctx.translate(this.width * 0.5, this.height * 0.5);
    ctx.scale(this.camera.zoom, this.camera.zoom);
    ctx.translate(-this.camera.x, -this.camera.y);

    const padWorld = 180 / this.camera.zoom;
    const viewMinX = this.camera.x - (this.width * 0.5) / this.camera.zoom - padWorld;
    const viewMaxX = this.camera.x + (this.width * 0.5) / this.camera.zoom + padWorld;
    const viewMinY = this.camera.y - (this.height * 0.5) / this.camera.zoom - padWorld;
    const viewMaxY = this.camera.y + (this.height * 0.5) / this.camera.zoom + padWorld;

    // 1. Concentric orbital tracks
    this.#drawOrbitalTracks(ctx);

    // 2. Soft glowing nebula zone backdrops for UNPACKED clusters
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (!node.isCluster || !node.unpacked) continue;
      if (
        node.x + node.unpackRadius < viewMinX ||
        node.x - node.unpackRadius > viewMaxX ||
        node.y + node.unpackRadius < viewMinY ||
        node.y - node.unpackRadius > viewMaxY
      ) {
        continue;
      }
      this.#drawUnpackedClusterZone(ctx, node);
    }

    // 3. Curved neon orbital arcs
    this.#drawEdges(ctx, viewMinX, viewMaxX, viewMinY, viewMaxY);

    // 4. Draw collapsed Nebula Cluster orbs & individual Star nodes
    const visibleLabelTargets = [];
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (node.isCluster && node.unpacked) continue;

      const r = node.radius;
      if (
        node.x + r * 2.2 < viewMinX ||
        node.x - r * 2.2 > viewMaxX ||
        node.y + r * 2.2 < viewMinY ||
        node.y - r * 2.2 > viewMaxY
      ) {
        continue;
      }

      visibleLabelTargets.push(node);
      if (node.isCluster) {
        this.#drawClusterOrb(ctx, node);
      } else {
        this.#drawNode(ctx, node);
      }
    }

    // 5. Second-pass collision-free pill labels on top
    this.#drawNodeLabels(ctx, visibleLabelTargets);

    ctx.restore();
  }

  #drawOrbitalTracks(ctx) {
    const root = this.physics.nodes.find((n) => n.isRoot);
    if (!root) return;

    const rootClusters = this.physics.nodes.filter((n) => n.isCluster && n.parentId === root.did);
    const hasRootClusters = rootClusters.length > 0;
    const hasMutualCluster = rootClusters.some((c) => c.clusterKind === 'mutual');
    const hasFollowingCluster = rootClusters.some((c) => c.clusterKind === 'following');
    const hasFollowerCluster = rootClusters.some((c) => c.clusterKind === 'follower');
    const hasUnchartedCluster = rootClusters.some((c) => c.clusterKind === 'uncharted');

    ctx.save();
    if (hasRootClusters) {
      if (hasMutualCluster) {
        ctx.beginPath();
        ctx.setLineDash([8, 8]);
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = 'rgba(255, 126, 226, 0.32)';
        ctx.arc(root.x, root.y, ORBIT_RADII.CLUSTER_MUTUAL, 0, Math.PI * 2);
        ctx.stroke();
      }

      if (hasFollowingCluster) {
        ctx.beginPath();
        ctx.setLineDash([9, 9]);
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = 'rgba(255, 216, 107, 0.28)';
        ctx.arc(root.x, root.y, ORBIT_RADII.CLUSTER_FOLLOWING, 0, Math.PI * 2);
        ctx.stroke();
      }

      if (hasFollowerCluster) {
        ctx.beginPath();
        ctx.setLineDash([10, 10]);
        ctx.lineWidth = 1.4;
        ctx.strokeStyle = 'rgba(86, 240, 255, 0.24)';
        ctx.arc(root.x, root.y, ORBIT_RADII.CLUSTER_OUTER, 0, Math.PI * 2);
        ctx.stroke();
      }

      if (hasUnchartedCluster) {
        ctx.beginPath();
        ctx.setLineDash([6, 12]);
        ctx.lineWidth = 1.3;
        ctx.strokeStyle = 'rgba(184, 146, 255, 0.26)';
        ctx.arc(root.x, root.y, ORBIT_RADII.CLUSTER_UNCHARTED, 0, Math.PI * 2);
        ctx.stroke();
      }
    } else {
      const hasDirectFollowing = this.physics.nodes.some((n) => !n.isRoot && !n.isCluster && n.depth === 1 && getRelationKind(n) === 'following');

      ctx.beginPath();
      ctx.setLineDash([8, 8]);
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = 'rgba(255, 126, 226, 0.28)';
      ctx.arc(root.x, root.y, ORBIT_RADII.ROOT_MUTUAL, 0, Math.PI * 2);
      ctx.stroke();

      if (hasDirectFollowing) {
        ctx.beginPath();
        ctx.setLineDash([9, 9]);
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = 'rgba(255, 216, 107, 0.26)';
        ctx.arc(root.x, root.y, ORBIT_RADII.ROOT_FOLLOWING, 0, Math.PI * 2);
        ctx.stroke();
      }

      ctx.beginPath();
      ctx.setLineDash([10, 10]);
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = 'rgba(86, 240, 255, 0.22)';
      ctx.arc(root.x, root.y, ORBIT_RADII.ROOT_OUTER, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.setLineDash([5, 7]);
    ctx.lineWidth = 1.3;
    for (const node of this.physics.nodes) {
      if (!node.isRoot && !node.isCluster && node.expanded) {
        const hasChildClusters = this.physics.nodes.some((c) => c.isCluster && c.parentId === node.did);
        ctx.beginPath();
        ctx.strokeStyle = node.followedByRoot
          ? 'rgba(255, 126, 226, 0.34)'
          : 'rgba(139, 146, 255, 0.34)';
        ctx.arc(node.x, node.y, hasChildClusters ? ORBIT_RADII.SUB_CLUSTER : ORBIT_RADII.SUB_MOON, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    ctx.setLineDash([]);
    ctx.restore();
  }

  #drawUnpackedClusterZone(ctx, cluster) {
    const { x, y, unpackRadius: r, clusterKind } = cluster;
    const isMutual = clusterKind === 'mutual';
    const isFollowing = clusterKind === 'following';

    ctx.save();
    const grad = ctx.createRadialGradient(x, y, r * 0.15, x, y, r);
    if (isMutual) {
      grad.addColorStop(0, 'rgba(255, 126, 226, 0.14)');
      grad.addColorStop(0.65, 'rgba(255, 216, 107, 0.06)');
      grad.addColorStop(1, 'rgba(255, 126, 226, 0)');
    } else if (isFollowing) {
      grad.addColorStop(0, 'rgba(255, 216, 107, 0.13)');
      grad.addColorStop(0.65, 'rgba(255, 159, 107, 0.05)');
      grad.addColorStop(1, 'rgba(255, 216, 107, 0)');
    } else {
      grad.addColorStop(0, 'rgba(86, 240, 255, 0.12)');
      grad.addColorStop(0.65, 'rgba(108, 122, 255, 0.05)');
      grad.addColorStop(1, 'rgba(86, 240, 255, 0)');
    }
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();

    ctx.beginPath();
    ctx.setLineDash([6, 8]);
    ctx.lineWidth = 1.25;
    ctx.strokeStyle = isMutual
      ? 'rgba(255, 126, 226, 0.34)'
      : isFollowing
        ? 'rgba(255, 216, 107, 0.34)'
        : 'rgba(86, 240, 255, 0.28)';
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.font = '700 11px ui-rounded, system-ui, sans-serif';
    ctx.fillStyle = isMutual
      ? 'rgba(255, 200, 244, 0.88)'
      : isFollowing
        ? 'rgba(255, 232, 162, 0.88)'
        : 'rgba(162, 238, 255, 0.82)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    const prefix = isMutual ? '★ ' : isFollowing ? '↗ ' : '↙ ';
    const sliceNote = cluster.unpackedSliceCount && cluster.unpackedSliceCount < cluster.totalCount
      ? `Top ${cluster.unpackedSliceCount} of ${cluster.totalCount}`
      : `${cluster.totalCount}`;
    ctx.fillText(`${prefix}${cluster.label} (${sliceNote})`, x, y - r - 6);

    ctx.restore();
  }

  #drawClusterOrb(ctx, cluster) {
    const { x, y, radius, clusterKind, totalCount } = cluster;
    const isHovered = cluster.did === this.hoveredDid;
    const isMutual = clusterKind === 'mutual';
    const isFollowing = clusterKind === 'following';
    const isUncharted = clusterKind === 'uncharted';
    const drawR = isHovered ? radius * 1.08 : radius;

    ctx.save();

    // 1. Multi-layered glowing nebula halo
    const auraR = drawR * 1.95;
    const aura = ctx.createRadialGradient(x, y, drawR * 0.25, x, y, auraR);
    if (isMutual) {
      aura.addColorStop(0, 'rgba(255, 126, 226, 0.45)');
      aura.addColorStop(0.5, 'rgba(255, 216, 107, 0.16)');
      aura.addColorStop(1, 'rgba(255, 126, 226, 0)');
    } else if (isFollowing) {
      aura.addColorStop(0, 'rgba(255, 216, 107, 0.44)');
      aura.addColorStop(0.5, 'rgba(255, 159, 107, 0.16)');
      aura.addColorStop(1, 'rgba(255, 216, 107, 0)');
    } else if (isUncharted) {
      aura.addColorStop(0, 'rgba(167, 139, 250, 0.44)');
      aura.addColorStop(0.5, 'rgba(255, 216, 107, 0.14)');
      aura.addColorStop(1, 'rgba(167, 139, 250, 0)');
    } else {
      aura.addColorStop(0, 'rgba(86, 240, 255, 0.4)');
      aura.addColorStop(0.5, 'rgba(99, 102, 241, 0.15)');
      aura.addColorStop(1, 'rgba(86, 240, 255, 0)');
    }
    ctx.fillStyle = aura;
    ctx.beginPath();
    ctx.arc(x, y, auraR, 0, Math.PI * 2);
    ctx.fill();

    // 2. Cute outer orbital swirl ring for mutual clusters
    if (isMutual) {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(-0.28);
      ctx.beginPath();
      ctx.ellipse(0, 0, drawR * 1.38, drawR * 0.46, 0, Math.PI, Math.PI * 2);
      ctx.lineWidth = 2.4;
      ctx.strokeStyle = 'rgba(255, 126, 226, 0.8)';
      ctx.stroke();
      ctx.restore();
    }

    // 3. Deep translucent cosmic core
    const coreGrad = ctx.createRadialGradient(x - drawR * 0.25, y - drawR * 0.25, 4, x, y, drawR);
    if (isMutual) {
      coreGrad.addColorStop(0, 'rgba(56, 24, 78, 0.94)');
      coreGrad.addColorStop(1, 'rgba(16, 12, 42, 0.94)');
    } else if (isFollowing) {
      coreGrad.addColorStop(0, 'rgba(66, 48, 22, 0.94)');
      coreGrad.addColorStop(1, 'rgba(20, 16, 40, 0.94)');
    } else if (isUncharted) {
      coreGrad.addColorStop(0, 'rgba(42, 26, 84, 0.94)');
      coreGrad.addColorStop(1, 'rgba(13, 14, 42, 0.94)');
    } else {
      coreGrad.addColorStop(0, 'rgba(20, 42, 86, 0.94)');
      coreGrad.addColorStop(1, 'rgba(10, 15, 44, 0.94)');
    }
    ctx.fillStyle = coreGrad;
    ctx.beginPath();
    ctx.arc(x, y, drawR, 0, Math.PI * 2);
    ctx.fill();

    // 4. Deterministic sparkling micro-constellation inside the orb
    const dotCount = Math.min(9, Math.max(5, Math.round(Math.log2(totalCount + 2) * 2)));
    let seed = hashString(cluster.did);
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    const pts = [];
    for (let i = 0; i < dotCount; i += 1) {
      const a = (i / dotCount) * Math.PI * 2 + nextRand() * 0.55;
      const dist = drawR * (0.48 + nextRand() * 0.3);
      const px = x + Math.cos(a) * dist;
      const py = y + Math.sin(a) * dist;
      const sampleMember = cluster.members[i];
      const dotColor = sampleMember && sampleMember.status !== 'unknown'
        ? (STATUS_META[sampleMember.status]?.color || '#8bf7ff')
        : isMutual
          ? '#ffd3f5'
          : isFollowing
            ? '#ffe79e'
            : isUncharted
              ? '#d6beff'
              : '#8bf7ff';
      pts.push({ px, py, dotColor, r: 1.8 + nextRand() * 1.4 });
    }

    ctx.beginPath();
    for (let i = 0; i < pts.length; i += 1) {
      const p1 = pts[i];
      const p2 = pts[(i + 1) % pts.length];
      ctx.moveTo(p1.px, p1.py);
      ctx.lineTo(p2.px, p2.py);
    }
    ctx.lineWidth = 0.85;
    ctx.strokeStyle = isMutual
      ? 'rgba(255, 160, 236, 0.28)'
      : isFollowing
        ? 'rgba(255, 216, 107, 0.3)'
        : 'rgba(139, 247, 255, 0.24)';
    ctx.stroke();

    for (const p of pts) {
      ctx.beginPath();
      ctx.fillStyle = p.dotColor;
      ctx.arc(p.px, p.py, p.r, 0, Math.PI * 2);
      ctx.fill();
    }

    // 5. Rim border
    ctx.beginPath();
    if (isUncharted) ctx.setLineDash([5, 5]);
    ctx.arc(x, y, drawR, 0, Math.PI * 2);
    ctx.lineWidth = isHovered ? 3.2 : 2.3;
    ctx.strokeStyle = isMutual
      ? '#ff7ee2'
      : isFollowing
        ? '#ffd86b'
        : isUncharted
          ? '#c4a6ff'
          : '#56f0ff';
    ctx.stroke();
    ctx.setLineDash([]);

    // 6. Front half of mutual Saturn ring
    if (isMutual) {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(-0.28);
      ctx.beginPath();
      ctx.ellipse(0, 0, drawR * 1.38, drawR * 0.46, 0, 0, Math.PI);
      ctx.lineWidth = 2.8;
      ctx.strokeStyle = '#ffd86b';
      ctx.stroke();
      ctx.restore();
    }

    if (cluster.loading) {
      const start = this.elapsedSec * 3.5;
      ctx.beginPath();
      ctx.arc(x, y, drawR + 6, start, start + Math.PI * 1.15);
      ctx.lineWidth = 2.6;
      ctx.strokeStyle = '#ffd86b';
      ctx.stroke();
    }

    // 7. Center count text (distinct symbol + number!)
    const countText = isUncharted
      ? `+${formatCompactNumber(totalCount)}`
      : isMutual
        ? `★ ${totalCount}`
        : isFollowing
          ? `↗ ${totalCount}`
          : String(totalCount);

    ctx.font = '800 14px ui-rounded, system-ui, sans-serif';
    ctx.fillStyle = isMutual ? '#ffe79e' : isFollowing ? '#fff0b8' : isUncharted ? '#e5d4ff' : '#e8fbff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(countText, x, y + 1);

    ctx.restore();
  }

  #drawEdges(ctx, minX, maxX, minY, maxY) {
    const edges = this.physics.edges;
    const focusDid = this.hoveredDid || this.selectedDid;
    const animatePulse = !this.physics.motionPaused && !this.physics.reducedMotion;

    ctx.save();
    ctx.lineCap = 'round';

    for (let i = 0; i < edges.length; i += 1) {
      const edge = edges[i];
      const a = this.physics.getNode(edge.source);
      const b = this.physics.getNode(edge.target);
      if (!a || !b) continue;

      if (
        Math.max(a.x, b.x) < minX ||
        Math.min(a.x, b.x) > maxX ||
        Math.max(a.y, b.y) < minY ||
        Math.min(a.y, b.y) > maxY
      ) {
        continue;
      }

      const isFocused = focusDid && (a.did === focusDid || b.did === focusDid);
      const bRelation = getRelationKind(b);
      const isMutual = edge.kind === 'mutual' || (a.isRoot && bRelation === 'mutual');
      const isFollowing = edge.kind === 'following' || (a.isRoot && bRelation === 'following');
      const isClusterMember = edge.kind === 'cluster-member';

      const mx = (a.x + b.x) * 0.5;
      const my = (a.y + b.y) * 0.5;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const curve = isClusterMember ? 0.06 : isMutual ? 0.14 : isFollowing ? 0.12 : 0.1;
      const cpx = mx - dy * curve;
      const cpy = my + dx * curve;

      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.quadraticCurveTo(cpx, cpy, b.x, b.y);

      if (isClusterMember) {
        ctx.lineWidth = isFocused ? 2 : 1;
        ctx.strokeStyle = isFocused
          ? 'rgba(86, 240, 255, 0.8)'
          : 'rgba(130, 198, 255, 0.24)';
      } else if (isMutual) {
        ctx.lineWidth = isFocused ? 2.8 : 1.9;
        ctx.strokeStyle = isFocused
          ? 'rgba(255, 140, 232, 0.92)'
          : 'rgba(255, 126, 226, 0.48)';
      } else if (isFollowing) {
        ctx.lineWidth = isFocused ? 2.4 : 1.5;
        ctx.strokeStyle = isFocused
          ? 'rgba(255, 224, 128, 0.92)'
          : 'rgba(255, 216, 107, 0.36)';
      } else if (b.isCluster && b.clusterKind === 'uncharted') {
        ctx.setLineDash([4, 6]);
        ctx.lineWidth = isFocused ? 2.2 : 1.3;
        ctx.strokeStyle = isFocused
          ? 'rgba(196, 166, 255, 0.85)'
          : 'rgba(167, 139, 250, 0.34)';
      } else {
        ctx.lineWidth = isFocused ? 2.2 : 1.3;
        ctx.strokeStyle = isFocused
          ? 'rgba(86, 240, 255, 0.85)'
          : 'rgba(86, 240, 255, 0.26)';
      }
      ctx.stroke();
      ctx.setLineDash([]);

      if (animatePulse && !isClusterMember && (isMutual || isFollowing || isFocused)) {
        const t = (this.elapsedSec * 0.24 + i * 0.17) % 1;
        const inv = 1 - t;
        const px = inv * inv * a.x + 2 * inv * t * cpx + t * t * b.x;
        const py = inv * inv * a.y + 2 * inv * t * cpy + t * t * b.y;
        ctx.beginPath();
        ctx.fillStyle = isMutual ? '#ff9ee8' : isFollowing ? '#ffd86b' : '#8bf7ff';
        ctx.arc(px, py, isFocused ? 2.8 : 2.1, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    ctx.restore();
  }

  #drawNode(ctx, node) {
    const { x, y, radius } = node;
    const isSelected = node.did === this.selectedDid;
    const isHovered = node.did === this.hoveredDid;
    const rel = getRelationKind(node);
    const isMutual = rel === 'mutual';
    const isFollowing = rel === 'following';
    const statusInfo = STATUS_META[node.status] || STATUS_META.unknown;

    ctx.save();

    if (node.isRoot || isMutual || isFollowing || isSelected || isHovered) {
      const auraR = radius * (node.isRoot ? 2.1 : isSelected ? 1.95 : 1.65);
      const aura = ctx.createRadialGradient(x, y, radius * 0.4, x, y, auraR);
      if (node.isRoot) {
        aura.addColorStop(0, 'rgba(255, 216, 107, 0.55)');
        aura.addColorStop(0.5, 'rgba(86, 240, 255, 0.22)');
        aura.addColorStop(1, 'rgba(86, 240, 255, 0)');
      } else if (isMutual) {
        aura.addColorStop(0, 'rgba(255, 126, 226, 0.48)');
        aura.addColorStop(0.6, 'rgba(255, 216, 107, 0.14)');
        aura.addColorStop(1, 'rgba(255, 126, 226, 0)');
      } else if (isFollowing) {
        aura.addColorStop(0, 'rgba(255, 216, 107, 0.44)');
        aura.addColorStop(0.6, 'rgba(255, 159, 107, 0.14)');
        aura.addColorStop(1, 'rgba(255, 216, 107, 0)');
      } else {
        aura.addColorStop(0, 'rgba(86, 240, 255, 0.42)');
        aura.addColorStop(1, 'rgba(86, 240, 255, 0)');
      }
      ctx.fillStyle = aura;
      ctx.beginPath();
      ctx.arc(x, y, auraR, 0, Math.PI * 2);
      ctx.fill();
    }

    if (isMutual) {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(-0.34);
      ctx.beginPath();
      ctx.ellipse(0, 0, radius * 1.48, radius * 0.5, 0, Math.PI, Math.PI * 2);
      ctx.lineWidth = 2.6;
      ctx.strokeStyle = 'rgba(255, 126, 226, 0.85)';
      ctx.stroke();
      ctx.restore();
    }

    if (node.expanded && !node.isRoot) {
      ctx.beginPath();
      ctx.setLineDash([3, 4]);
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = 'rgba(86, 240, 255, 0.65)';
      ctx.arc(x, y, radius + 6, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    const sprite = this.sprites.getSprite(node);
    const drawR = isHovered ? radius * 1.07 : radius;
    ctx.drawImage(sprite, x - drawR, y - drawR, drawR * 2, drawR * 2);

    ctx.beginPath();
    ctx.arc(x, y, drawR, 0, Math.PI * 2);
    ctx.lineWidth = node.isRoot ? 3.5 : isMutual ? 2.6 : isFollowing ? 2.4 : 1.8;
    ctx.strokeStyle = node.isRoot
      ? '#ffd86b'
      : isMutual
        ? '#ff7ee2'
        : isFollowing
          ? '#ffd86b'
          : isSelected || isHovered
            ? '#56f0ff'
            : 'rgba(139, 198, 255, 0.72)';
    ctx.stroke();

    if (isMutual) {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(-0.34);
      ctx.beginPath();
      ctx.ellipse(0, 0, radius * 1.48, radius * 0.5, 0, 0, Math.PI);
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#ffd86b';
      ctx.stroke();
      ctx.restore();

      const mx = x - drawR * 0.78;
      const my = y - drawR * 0.78;
      ctx.beginPath();
      ctx.arc(mx, my, 6.5, 0, Math.PI * 2);
      ctx.fillStyle = '#120b2d';
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#ff7ee2';
      ctx.stroke();
      ctx.fillStyle = '#ffd86b';
      this.#drawFourPointStar(ctx, mx, my, 4.4);
    } else if (isFollowing) {
      // Cute golden top-left outgoing arrow badge (↗) so Following stars are distinct by shape + color
      const mx = x - drawR * 0.78;
      const my = y - drawR * 0.78;
      ctx.beginPath();
      ctx.arc(mx, my, 6.2, 0, Math.PI * 2);
      ctx.fillStyle = '#16122c';
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#ffd86b';
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(mx - 2.6, my + 2.6);
      ctx.lineTo(mx + 2.4, my - 2.4);
      ctx.moveTo(mx - 0.6, my - 2.4);
      ctx.lineTo(mx + 2.4, my - 2.4);
      ctx.lineTo(mx + 2.4, my + 0.6);
      ctx.lineWidth = 1.6;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = '#ffd86b';
      ctx.stroke();
    }

    if (isSelected) {
      const pulse = (!this.physics.motionPaused && !this.physics.reducedMotion)
        ? 1 + 0.06 * Math.sin(this.elapsedSec * 4)
        : 1;
      ctx.beginPath();
      ctx.arc(x, y, (drawR + 7) * pulse, 0, Math.PI * 2);
      ctx.lineWidth = 2.4;
      ctx.strokeStyle = '#ffd86b';
      ctx.stroke();
    }

    const bx = x + drawR * 0.72;
    const by = y + drawR * 0.72;
    const br = node.isRoot ? 9.5 : 7.2;

    ctx.beginPath();
    ctx.arc(bx, by, br, 0, Math.PI * 2);
    ctx.fillStyle = '#070b20';
    ctx.fill();
    ctx.lineWidth = 1.8;
    ctx.strokeStyle = statusInfo.color;
    ctx.stroke();

    ctx.fillStyle = statusInfo.color;
    if (node.status === 'active') {
      this.#drawFourPointStar(ctx, bx, by, br * 0.68);
    } else if (node.status === 'recent') {
      ctx.beginPath();
      ctx.arc(bx, by, br * 0.48, -Math.PI / 2, Math.PI / 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(bx, by, br * 0.48, 0, Math.PI * 2);
      ctx.lineWidth = 1.1;
      ctx.strokeStyle = statusInfo.color;
      ctx.stroke();
    } else if (node.status === 'inactive') {
      ctx.beginPath();
      ctx.arc(bx, by, br * 0.48, 0.35, Math.PI * 1.75);
      ctx.arc(bx + br * 0.22, by - br * 0.14, br * 0.38, Math.PI * 1.65, 0.45, true);
      ctx.closePath();
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.arc(bx, by, br * 0.3, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }

  #drawNodeLabels(ctx, visibleNodes) {
    if (!visibleNodes.length) return;

    const score = (node) => {
      if (node.did === this.hoveredDid) return 1000;
      if (node.did === this.selectedDid) return 900;
      if (node.isRoot) return 800;
      if (node.isCluster) return 750;
      if (node.expanded) return 700;
      if (node.followedByRoot) return 600;
      if (node.depth === 1) return 400;
      return 200;
    };

    const sorted = [...visibleNodes].sort((a, b) => score(b) - score(a));
    const placedBoxes = [];

    ctx.save();
    for (let i = 0; i < sorted.length; i += 1) {
      const node = sorted[i];
      const isSelected = node.did === this.selectedDid;
      const isHovered = node.did === this.hoveredDid;
      // Allow cluster pills to participate in priority decluttering so dense rings never overlap labels
      const mustShow = node.isRoot || isSelected || isHovered || node.expanded;

      const eligible =
        mustShow ||
        node.isCluster ||
        (node.followedByRoot && this.camera.zoom >= 0.52) ||
        (node.depth === 1 && this.camera.zoom >= 0.65) ||
        this.camera.zoom >= 0.78;

      if (!eligible) continue;

      let label;
      if (node.isCluster) {
        label = node.loading ? 'Charting…' : node.label;
      } else if (node.isRoot) {
        label = `@${node.handle}`;
      } else {
        label = node.displayName || node.handle;
      }

      const shortLabel = label.length > 22 ? `${label.slice(0, 21)}…` : label;
      const fontSize = node.isRoot ? 13 : node.isCluster ? 12 : 11;

      ctx.font = `${node.isRoot || isSelected || node.isCluster ? '700' : '600'} ${fontSize}px ui-rounded, system-ui, sans-serif`;
      const metrics = ctx.measureText(shortLabel);
      const pillW = metrics.width + 14;
      const pillH = fontSize + 7;
      const drawR = isHovered ? node.radius * 1.07 : node.radius;
      const px = node.x - pillW * 0.5;
      const py = node.y + drawR + 9;
      const box = { x1: px - 3, y1: py - 2, x2: px + pillW + 3, y2: py + pillH + 2 };

      if (!mustShow) {
        let collides = false;
        for (let j = 0; j < placedBoxes.length; j += 1) {
          const b = placedBoxes[j];
          if (box.x1 < b.x2 && box.x2 > b.x1 && box.y1 < b.y2 && box.y2 > b.y1) {
            collides = true;
            break;
          }
        }
        if (!collides) {
          for (let j = 0; j < visibleNodes.length; j += 1) {
            const other = visibleNodes[j];
            if (other.did === node.did) continue;
            const r = other.radius + 3;
            if (
              other.x + r > box.x1 &&
              other.x - r < box.x2 &&
              other.y + r > box.y1 &&
              other.y - r < box.y2
            ) {
              collides = true;
              break;
            }
          }
        }
        if (collides) continue;
      }

      placedBoxes.push(box);

      ctx.beginPath();
      ctx.roundRect(px, py, pillW, pillH, pillH / 2);
      ctx.fillStyle = node.isRoot
        ? 'rgba(18, 22, 54, 0.94)'
        : isSelected || isHovered
          ? 'rgba(26, 22, 66, 0.96)'
          : 'rgba(8, 12, 34, 0.88)';
      ctx.fill();

      const rel = getRelationKind(node);
      ctx.lineWidth = 1;
      ctx.strokeStyle = node.isRoot || isSelected
        ? 'rgba(255, 216, 107, 0.7)'
        : rel === 'mutual'
          ? 'rgba(255, 126, 226, 0.55)'
          : rel === 'following'
            ? 'rgba(255, 216, 107, 0.55)'
            : node.isCluster && node.clusterKind === 'uncharted'
              ? 'rgba(196, 166, 255, 0.55)'
              : 'rgba(130, 178, 255, 0.34)';
      ctx.stroke();

      ctx.fillStyle = node.isRoot
        ? '#ffe79e'
        : node.isCluster && node.clusterKind === 'mutual'
          ? '#ffd3f5'
          : node.isCluster && node.clusterKind === 'following'
            ? '#ffe79e'
            : '#f2f6ff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(shortLabel, node.x, py + pillH / 2 + 0.5);
    }
    ctx.restore();
  }

  #drawFourPointStar(ctx, cx, cy, size) {
    const inner = size * 0.34;
    ctx.beginPath();
    ctx.moveTo(cx, cy - size);
    ctx.lineTo(cx + inner, cy - inner);
    ctx.lineTo(cx + size, cy);
    ctx.lineTo(cx + inner, cy + inner);
    ctx.lineTo(cx, cy + size);
    ctx.lineTo(cx - inner, cy + inner);
    ctx.lineTo(cx - size, cy);
    ctx.lineTo(cx - inner, cy - inner);
    ctx.closePath();
    ctx.fill();
  }

  #bindEvents() {
    const resizeObserver = new ResizeObserver(() => this.resize());
    if (this.canvas.parentElement) {
      resizeObserver.observe(this.canvas.parentElement);
    }

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const rect = this.canvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
        this.zoomBy(factor, sx, sy);
      },
      { passive: false },
    );

    this.canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      this.canvas.setPointerCapture(e.pointerId);

      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      this.activePointers.set(e.pointerId, { x: sx, y: sy });

      if (this.activePointers.size === 2) {
        const pts = [...this.activePointers.values()];
        this.pinchStartDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
        this.pinchStartZoom = this.camera.targetZoom;
        this.dragState = null;
        this.physics.draggedNodeId = null;
        return;
      }

      const hit = this.hitTest(sx, sy, e.pointerType === 'touch');
      this.dragState = {
        pointerId: e.pointerId,
        startX: sx,
        startY: sy,
        lastX: sx,
        lastY: sy,
        moved: false,
        node: hit,
      };

      if (hit) {
        this.physics.draggedNodeId = hit.did;
      }
      this.canvas.style.cursor = 'grabbing';
      this.requestFrame();
    });

    this.canvas.addEventListener('pointermove', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      if (this.activePointers.has(e.pointerId)) {
        this.activePointers.set(e.pointerId, { x: sx, y: sy });
      }

      if (this.activePointers.size === 2) {
        const pts = [...this.activePointers.values()];
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
        const midX = (pts[0].x + pts[1].x) * 0.5;
        const midY = (pts[0].y + pts[1].y) * 0.5;
        const desiredZoom = Math.min(2.6, Math.max(0.24, this.pinchStartZoom * (dist / this.pinchStartDist)));
        const factor = desiredZoom / this.camera.targetZoom;
        this.zoomBy(factor, midX, midY);
        return;
      }

      if (this.dragState && this.dragState.pointerId === e.pointerId) {
        const dx = sx - this.dragState.lastX;
        const dy = sy - this.dragState.lastY;
        const totalDist = Math.hypot(sx - this.dragState.startX, sy - this.dragState.startY);
        if (totalDist > 6) {
          this.dragState.moved = true;
        }

        if (this.dragState.node && this.dragState.moved) {
          const world = this.screenToWorld(sx, sy);
          this.dragState.node.x = world.x;
          this.dragState.node.y = world.y;
          this.physics.reheat(0.3);
        } else if (!this.dragState.node) {
          this.camera.targetX -= dx / this.camera.zoom;
          this.camera.targetY -= dy / this.camera.zoom;
          this.camera.x = this.camera.targetX;
          this.camera.y = this.camera.targetY;
        }

        this.dragState.lastX = sx;
        this.dragState.lastY = sy;
        this.requestFrame();
        return;
      }

      if (e.pointerType !== 'touch') {
        const hit = this.hitTest(sx, sy, false);
        const nextHover = hit ? hit.did : null;
        if (nextHover !== this.hoveredDid) {
          this.hoveredDid = nextHover;
          this.physics.hoveredNodeId = nextHover;
          this.canvas.style.cursor = hit ? 'pointer' : 'grab';
          this.callbacks.onHoverNode?.(hit, sx, sy);
          this.requestFrame();
        } else if (hit) {
          this.callbacks.onHoverNode?.(hit, sx, sy);
        }
      }
    });

    const endPointer = (e) => {
      this.activePointers.delete(e.pointerId);
      if (this.dragState && this.dragState.pointerId === e.pointerId) {
        const { node, moved } = this.dragState;
        this.dragState = null;
        this.physics.draggedNodeId = null;
        this.canvas.style.cursor = this.hoveredDid ? 'pointer' : 'grab';

        if (!moved && node) {
          if (node.isCluster) {
            this.hoveredDid = null;
            this.physics.hoveredNodeId = null;
            this.callbacks.onHoverNode?.(null, 0, 0);
            this.callbacks.onSelectCluster?.(node);
          } else {
            this.callbacks.onSelectNode?.(node);
          }
        } else if (moved && node) {
          this.callbacks.onNodeMoved?.();
        }
        this.requestFrame();
      }
    };

    this.canvas.addEventListener('pointerup', endPointer);
    this.canvas.addEventListener('pointercancel', endPointer);
    this.canvas.addEventListener('pointerleave', () => {
      if (this.hoveredDid) {
        this.hoveredDid = null;
        this.physics.hoveredNodeId = null;
        this.callbacks.onHoverNode?.(null, 0, 0);
        this.requestFrame();
      }
    });

    // Keyboard navigation directly on the constellation canvas (cycles both stars & collapsed clusters)
    this.canvas.addEventListener('keydown', (e) => {
      const navigable = this.physics.nodes.filter((n) => !(n.isCluster && n.unpacked));
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        this.zoomBy(1.25);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        this.zoomBy(1 / 1.25);
      } else if (e.key === '0') {
        e.preventDefault();
        this.callbacks.onResetView?.();
      } else if (e.key === ' ') {
        e.preventDefault();
        this.callbacks.onToggleMotion?.();
      } else if (navigable.length > 0 && (e.key === 'ArrowRight' || e.key === 'ArrowDown')) {
        e.preventDefault();
        this.keyboardFocusIndex = (this.keyboardFocusIndex + 1) % navigable.length;
        const target = navigable[this.keyboardFocusIndex];
        this.setSelected(target.did);
        if (target.isCluster) {
          this.camera.targetX = target.x;
          this.camera.targetY = target.y;
          this.requestFrame();
        } else {
          this.focusNode(target);
        }
        this.callbacks.onKeyboardFocusNode?.(target);
      } else if (navigable.length > 0 && (e.key === 'ArrowLeft' || e.key === 'ArrowUp')) {
        e.preventDefault();
        this.keyboardFocusIndex = (this.keyboardFocusIndex - 1 + navigable.length) % navigable.length;
        const target = navigable[this.keyboardFocusIndex];
        this.setSelected(target.did);
        if (target.isCluster) {
          this.camera.targetX = target.x;
          this.camera.targetY = target.y;
          this.requestFrame();
        } else {
          this.focusNode(target);
        }
        this.callbacks.onKeyboardFocusNode?.(target);
      } else if (e.key === 'Enter' && navigable.length > 0 && this.keyboardFocusIndex >= 0) {
        e.preventDefault();
        const target = navigable[this.keyboardFocusIndex % navigable.length];
        if (target) {
          if (target.isCluster) {
            this.callbacks.onSelectCluster?.(target);
          } else {
            this.callbacks.onSelectNode?.(target);
          }
        }
      }
    });
  }
}
