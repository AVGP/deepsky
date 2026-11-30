import { GRAPH_LIMITS } from './config.js';
import { compareBySharedAndActivity } from './utils.js';

/**
 * High-performance 2D Orbital Force-Directed Physics Engine with Nebula Star Clusters
 * Supports:
 *  - Barnes-Hut Quadtree O(N log N) repulsion + spatial-hash collision resolution
 *  - First-class Nebula Cluster nodes (mutual, follower, and uncharted deep-space clusters)
 *  - Semantic-zoom dual-ring unpacking into individual nodes & lossless re-collapsing
 *  - Automatic thermal cooling so CPU drops to 0% when settled/paused
 */

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

export const ORBIT_RADII = {
  ROOT_MUTUAL: 174,
  ROOT_FOLLOWING: 256,
  ROOT_OUTER: 338,
  CLUSTER_MUTUAL: 225,
  CLUSTER_FOLLOWING: 405,
  CLUSTER_OUTER: 590,
  CLUSTER_UNCHARTED: 760,
  EXPANDED_HUB: 720,
  SUB_MOON: 162,
  SUB_CLUSTER: 205,
};

export function getRelationKind(node) {
  if (!node) return 'follower';
  if (node.isRoot) return 'root';
  if (node.isCluster) return node.clusterKind || 'follower';
  if (node.followedByRoot && node.followsRoot) return 'mutual';
  if (node.followedByRoot) return 'following';
  return 'follower';
}

class QuadNode {
  constructor(cx, cy, halfSize) {
    this.cx = cx;
    this.cy = cy;
    this.halfSize = halfSize;
    this.mass = 0;
    this.comX = 0;
    this.comY = 0;
    this.body = null;
    this.children = null;
  }

  insert(body, depth = 0) {
    if (this.mass === 0) {
      this.body = body;
      this.mass = body.mass;
      this.comX = body.x;
      this.comY = body.y;
      return;
    }

    const totalMass = this.mass + body.mass;
    this.comX = (this.comX * this.mass + body.x * body.mass) / totalMass;
    this.comY = (this.comY * this.mass + body.y * body.mass) / totalMass;
    this.mass = totalMass;

    if (depth >= 12) return;

    if (!this.children) {
      this.#subdivide();
      const existing = this.body;
      this.body = null;
      if (existing) {
        this.#childFor(existing.x, existing.y).insert(existing, depth + 1);
      }
    }

    this.#childFor(body.x, body.y).insert(body, depth + 1);
  }

  #subdivide() {
    const q = this.halfSize * 0.5;
    this.children = [
      new QuadNode(this.cx - q, this.cy - q, q),
      new QuadNode(this.cx + q, this.cy - q, q),
      new QuadNode(this.cx - q, this.cy + q, q),
      new QuadNode(this.cx + q, this.cy + q, q),
    ];
  }

  #childFor(x, y) {
    const east = x >= this.cx ? 1 : 0;
    const south = y >= this.cy ? 2 : 0;
    return this.children[east | south];
  }

  applyForce(body, strength, theta) {
    if (this.mass === 0 || this.body === body) return;

    let dx = body.x - this.comX;
    let dy = body.y - this.comY;
    let distSq = dx * dx + dy * dy;

    if (distSq < 1) {
      dx = (Math.random() - 0.5) * 2;
      dy = (Math.random() - 0.5) * 2;
      distSq = dx * dx + dy * dy + 1;
    }

    const dist = Math.sqrt(distSq);
    const width = this.halfSize * 2;

    if (!this.children || width / dist < theta) {
      const clampedSq = Math.max(distSq, 625);
      const f = (strength * this.mass) / clampedSq;
      body.fx += (dx / dist) * f;
      body.fy += (dy / dist) * f;
      return;
    }

    for (let i = 0; i < 4; i += 1) {
      this.children[i].applyForce(body, strength, theta);
    }
  }
}

export class OrbitalPhysics {
  constructor() {
    this.nodes = [];
    this.nodeMap = new Map();
    this.edges = [];
    this.edgeKeys = new Set();
    this.sharedMap = new Map(); // did -> Set<sharedDid>

    this.alpha = 0;
    this.alphaMin = 0.004;
    this.alphaDecay = 0.018;
    this.velocityDecay = 0.78;
    this.repulsionStrength = 3600;
    this.theta = 0.72;
    this.swirlSpeed = 0.032; // Gentle dreamy orbital drift (rad/s)

    this.draggedNodeId = null;
    this.hoveredNodeId = null;
    this.motionPaused = false;
    this.reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches || false;
  }

  clear() {
    this.nodes.length = 0;
    this.nodeMap.clear();
    this.edges.length = 0;
    this.edgeKeys.clear();
    this.sharedMap.clear();
    this.alpha = 0;
    this.draggedNodeId = null;
    this.hoveredNodeId = null;
  }

  #seedSharedDids(did, sharedDids) {
    if (!did || !Array.isArray(sharedDids) || !sharedDids.length) return;
    let set = this.sharedMap.get(did);
    if (!set) {
      set = new Set();
      this.sharedMap.set(did, set);
    }
    for (const other of sharedDids) {
      if (other && other !== did) set.add(other);
    }
  }

  /**
   * Symmetrically records a shared connection between two accounts in the root's neighborhood.
   * Returns true if at least one new link was recorded.
   */
  recordSharedPair(didA, didB) {
    if (!didA || !didB || didA === didB) return false;
    let changed = false;

    for (const [src, dst] of [[didA, didB], [didB, didA]]) {
      let set = this.sharedMap.get(src);
      if (!set) {
        set = new Set();
        this.sharedMap.set(src, set);
      }
      if (!set.has(dst)) {
        set.add(dst);
        changed = true;
      }
      const live = this.nodeMap.get(src);
      if (live && !live.isCluster) {
        live.sharedConnections = set.size;
      }
    }

    return changed;
  }

  getSharedCount(did) {
    const set = this.sharedMap.get(did);
    if (set) return set.size;
    const live = this.nodeMap.get(did);
    return live && typeof live.sharedConnections === 'number' ? live.sharedConnections : 0;
  }

  getSharedDids(did) {
    const set = this.sharedMap.get(did);
    return set ? [...set] : [];
  }

  syncSharedCountsToClusters() {
    for (const node of this.nodes) {
      if (node.isCluster && node.members.length) {
        for (const m of node.members) {
          m.sharedConnections = this.getSharedCount(m.did);
        }
      } else if (!node.isCluster) {
        node.sharedConnections = this.getSharedCount(node.did);
      }
    }
  }

  setReducedMotion(enabled) {
    this.reducedMotion = Boolean(enabled);
  }

  setMotionPaused(paused) {
    this.motionPaused = Boolean(paused);
    if (!this.motionPaused && this.alpha < 0.08) {
      this.reheat(0.18);
    }
  }

  reheat(targetAlpha = 0.75) {
    this.alpha = Math.max(this.alpha, targetAlpha);
  }

  getNode(did) {
    return this.nodeMap.get(did) || null;
  }

  getClusters() {
    return this.nodes.filter((n) => n.isCluster);
  }

  hasClusters() {
    return this.nodes.some((n) => n.isCluster);
  }

  computeClusterRadius(count) {
    return Math.round(28 + Math.min(20, Math.log2(Math.max(2, count)) * 3.1));
  }

  computeUnpackRadius(memberCount) {
    const visibleCount = Math.min(memberCount, GRAPH_LIMITS.MAX_UNPACK_PER_CLUSTER);
    if (visibleCount <= 10) return 108;
    const outerR = Math.min(168, 126 + Math.max(0, visibleCount - 18) * 3.5);
    return Math.round(outerR + 34);
  }

  computeNodeRadius(node) {
    if (node.isCluster) return this.computeClusterRadius(node.totalCount || node.members?.length || 1);
    if (node.isRoot) return 34;
    if (node.expanded) return 24;
    if (node.followedByRoot && node.followsRoot) return 20;
    if (node.followedByRoot) return 18;
    if (node.clusterId) return 16;
    if (node.depth === 1) return 18;
    return 15;
  }

  computeTargetOrbit(node) {
    if (node.isRoot) return 0;
    if (node.isCluster) {
      const parent = node.parentId ? this.nodeMap.get(node.parentId) : null;
      if (parent && !parent.isRoot) return ORBIT_RADII.SUB_CLUSTER;
      if (node.clusterKind === 'mutual') return ORBIT_RADII.CLUSTER_MUTUAL;
      if (node.clusterKind === 'following') return ORBIT_RADII.CLUSTER_FOLLOWING;
      if (node.clusterKind === 'uncharted') return ORBIT_RADII.CLUSTER_UNCHARTED;
      return ORBIT_RADII.CLUSTER_OUTER;
    }
    if (node.clusterId && typeof node.clusterRingRadius === 'number') {
      return node.clusterRingRadius;
    }
    if (node.expanded) {
      return Math.max(ORBIT_RADII.EXPANDED_HUB, node.expandedOrbit || ORBIT_RADII.EXPANDED_HUB);
    }
    if (node.depth === 1) {
      if (node.followedByRoot && node.followsRoot) return ORBIT_RADII.ROOT_MUTUAL;
      if (node.followedByRoot) return ORBIT_RADII.ROOT_FOLLOWING;
      return ORBIT_RADII.ROOT_OUTER;
    }
    return ORBIT_RADII.SUB_MOON;
  }

  upsertNode(data, { parentId = null, spawnIndex = 0, spawnTotal = 1, preservePosition = false } = {}) {
    if (data.isCluster) {
      return this.upsertCluster(data, { parentId, spawnIndex, spawnTotal, preservePosition });
    }

    const existing = this.nodeMap.get(data.did);
    this.#seedSharedDids(data.did, data.sharedDids);
    const liveShared = Math.max(
      this.getSharedCount(data.did),
      typeof data.sharedConnections === 'number' ? data.sharedConnections : 0,
    );

    if (existing) {
      Object.assign(existing, {
        handle: data.handle ?? existing.handle,
        displayName: data.displayName ?? existing.displayName,
        avatar: data.avatar || existing.avatar,
        avatarFull: data.avatarFull || existing.avatarFull,
        bio: data.bio || existing.bio,
        followersCount: data.followersCount ?? existing.followersCount,
        followsCount: data.followsCount ?? existing.followsCount,
        postsCount: data.postsCount ?? existing.postsCount,
        followedByRoot: existing.followedByRoot || Boolean(data.followedByRoot),
        followsRoot: existing.followsRoot || Boolean(data.followsRoot),
        sharedConnections: Math.max(existing.sharedConnections || 0, liveShared),
        isRoot: existing.isRoot || Boolean(data.isRoot),
        expanded: existing.expanded || Boolean(data.expanded),
        followersCursor: data.followersCursor !== undefined ? data.followersCursor : existing.followersCursor,
        loadedFollowerCount: data.loadedFollowerCount ?? existing.loadedFollowerCount,
        followsCursor: data.followsCursor !== undefined ? data.followsCursor : existing.followsCursor,
        loadedFollowsCount: data.loadedFollowsCount ?? existing.loadedFollowsCount,
        status: data.status && data.status !== 'unknown' ? data.status : existing.status,
        activityAt: data.activityAt !== undefined ? data.activityAt : existing.activityAt,
        lastPost: data.lastPost !== undefined ? data.lastPost : existing.lastPost,
      });
      existing.radius = this.computeNodeRadius(existing);
      existing.targetOrbit = this.computeTargetOrbit(existing);
      existing.mass = existing.isRoot ? 8 : existing.expanded ? 2.6 : 1;
      return { node: existing, created: false };
    }

    const isRoot = Boolean(data.isRoot);
    const parent = parentId ? this.nodeMap.get(parentId) : null;
    const depth = typeof data.depth === 'number'
      ? data.depth
      : isRoot
        ? 0
        : parent
          ? (parent.isCluster ? parent.depth : parent.depth + 1)
          : 1;

    const node = {
      did: data.did,
      isCluster: false,
      handle: data.handle || data.did,
      displayName: data.displayName || data.handle || data.did,
      avatar: data.avatar || '',
      avatarFull: data.avatarFull || '',
      bio: data.bio || '',
      followersCount: data.followersCount ?? null,
      followsCount: data.followsCount ?? null,
      postsCount: data.postsCount ?? null,
      isRoot,
      depth,
      parentId: isRoot ? null : (data.parentId ?? parentId),
      clusterId: data.clusterId ?? null,
      clusterRingRadius: data.clusterRingRadius ?? null,
      expandedOrbit: data.expandedOrbit ?? null,
      followedByRoot: Boolean(data.followedByRoot),
      followsRoot: data.followsRoot !== undefined ? Boolean(data.followsRoot) : (!isRoot && depth === 1 && !data.followedByRoot),
      sharedConnections: liveShared,
      expanded: Boolean(data.expanded),
      followersCursor: data.followersCursor ?? null,
      loadedFollowerCount: data.loadedFollowerCount ?? 0,
      followsCursor: data.followsCursor ?? null,
      loadedFollowsCount: data.loadedFollowsCount ?? 0,
      status: data.status || 'unknown',
      activityAt: data.activityAt,
      lastPost: data.lastPost ?? null,
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      fx: 0,
      fy: 0,
      radius: 18,
      targetOrbit: 0,
      mass: 1,
      orbitDir: (spawnIndex % 2 === 0 ? 1 : -1) * (depth % 2 === 0 ? -1 : 1),
    };

    node.radius = this.computeNodeRadius(node);
    node.targetOrbit = this.computeTargetOrbit(node);
    node.mass = isRoot ? 8 : node.expanded ? 2.6 : 1;

    if (preservePosition && typeof data.x === 'number' && typeof data.y === 'number') {
      node.x = data.x;
      node.y = data.y;
    } else if (isRoot) {
      node.x = 0;
      node.y = 0;
    } else if (parent && !parent.isRoot) {
      const outwardAngle = Math.atan2(parent.y, parent.x) || 0;
      const angle = spawnTotal > 0
        ? outwardAngle + (spawnIndex / spawnTotal) * Math.PI * 2
        : outwardAngle + spawnIndex * GOLDEN_ANGLE;
      const r = node.targetOrbit * (0.96 + (spawnIndex % 2) * 0.06);
      node.x = parent.x + Math.cos(angle) * r;
      node.y = parent.y + Math.sin(angle) * r;
    } else {
      // Arrange ranked direct connections clockwise starting from 12 o'clock (-π/2)
      const baseAngle = spawnTotal > 0
        ? -Math.PI / 2 + (spawnIndex / spawnTotal) * Math.PI * 2
        : -Math.PI / 2 + spawnIndex * GOLDEN_ANGLE;
      const r = node.targetOrbit * (0.95 + (spawnIndex % 3) * 0.05);
      node.x = Math.cos(baseAngle) * r;
      node.y = Math.sin(baseAngle) * r;
    }

    this.nodes.push(node);
    this.nodeMap.set(node.did, node);
    return { node, created: true };
  }

  upsertCluster(data, { parentId = null, spawnIndex = 0, spawnTotal = 1, preservePosition = false } = {}) {
    const existing = this.nodeMap.get(data.did);
    if (existing && existing.isCluster) {
      existing.label = data.label ?? existing.label;
      existing.totalCount = data.totalCount ?? existing.totalCount;
      existing.members = Array.isArray(data.members) ? data.members : existing.members;
      existing.clusterKind = data.clusterKind ?? existing.clusterKind;
      existing.loading = data.loading ?? existing.loading;
      existing.radius = this.computeClusterRadius(existing.totalCount);
      existing.unpackRadius = this.computeUnpackRadius(existing.members.length);
      existing.targetOrbit = this.computeTargetOrbit(existing);
      return { node: existing, created: false };
    }

    const parent = parentId ? this.nodeMap.get(parentId) : null;
    const depth = typeof data.depth === 'number'
      ? data.depth
      : parent
        ? parent.depth + 1
        : 1;
    const members = Array.isArray(data.members)
      ? data.members.map((m) => {
        this.#seedSharedDids(m.did, m.sharedDids);
        return {
          ...m,
          sharedConnections: Math.max(
            this.getSharedCount(m.did),
            typeof m.sharedConnections === 'number' ? m.sharedConnections : 0,
          ),
        };
      })
      : [];
    const totalCount = typeof data.totalCount === 'number' ? data.totalCount : members.length;

    const cluster = {
      did: data.did,
      isCluster: true,
      clusterKind: data.clusterKind || 'follower',
      unchartedKind: data.unchartedKind || 'followers',
      label: data.label || 'Star Cluster',
      handle: data.label || 'cluster',
      displayName: data.label || 'Star Cluster',
      totalCount,
      members,
      unpacked: Boolean(data.unpacked),
      loading: Boolean(data.loading),
      isRoot: false,
      depth,
      parentId: data.parentId ?? parentId,
      followedByRoot: data.clusterKind === 'mutual' || data.clusterKind === 'following',
      followsRoot: data.clusterKind === 'mutual' || data.clusterKind === 'follower',
      expanded: false,
      status: 'unknown',
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      fx: 0,
      fy: 0,
      radius: this.computeClusterRadius(totalCount),
      unpackRadius: this.computeUnpackRadius(members.length),
      targetOrbit: 0,
      mass: 3.2,
      orbitDir: data.clusterKind === 'mutual' ? 1 : data.clusterKind === 'following' ? -1 : 1,
    };

    cluster.targetOrbit = this.computeTargetOrbit(cluster);

    if (preservePosition && typeof data.x === 'number' && typeof data.y === 'number') {
      cluster.x = data.x;
      cluster.y = data.y;
    } else if (parent && !parent.isRoot) {
      const outwardAngle = Math.atan2(parent.y, parent.x) || 0;
      const angle = spawnTotal > 0
        ? outwardAngle + ((spawnIndex - (spawnTotal - 1) / 2) / Math.max(1, spawnTotal)) * Math.PI * 1.5
        : outwardAngle;
      cluster.x = parent.x + Math.cos(angle) * cluster.targetOrbit;
      cluster.y = parent.y + Math.sin(angle) * cluster.targetOrbit;
    } else {
      // Place ranked clusters clockwise starting at 12 o'clock (-π/2) so #1 highest-shared is at the top
      const offset = cluster.clusterKind === 'mutual'
        ? -Math.PI / 2
        : cluster.clusterKind === 'following'
          ? -Math.PI / 2 + 0.14
          : cluster.clusterKind === 'uncharted'
            ? Math.PI * 0.72
            : -Math.PI / 2 - 0.14;
      const angle = spawnTotal > 0
        ? offset + (spawnIndex / spawnTotal) * Math.PI * 2
        : offset + spawnIndex * GOLDEN_ANGLE;
      cluster.x = Math.cos(angle) * cluster.targetOrbit;
      cluster.y = Math.sin(angle) * cluster.targetOrbit;
    }

    this.nodes.push(cluster);
    this.nodeMap.set(cluster.did, cluster);
    return { node: cluster, created: true };
  }

  /**
   * Unpacks a loaded Nebula Cluster in-place into dual concentric mini-rings of individual star nodes.
   * For large dynamically-scaled mega-account clusters (> 26 members), materializes the top 26
   * ranked stars (plus `ensureDid` if inspecting a specific member from the Star Directory) so
   * zoomed views stay crisp and mobile/3G bandwidth stays tightly bounded.
   */
  unpackCluster(clusterDid, { ensureDid = null } = {}) {
    const cluster = this.nodeMap.get(clusterDid);
    if (!cluster || !cluster.isCluster || !cluster.members.length) {
      return [];
    }

    // If already unpacked and a specific out-of-slice member was requested from the Table, materialize it!
    if (cluster.unpacked) {
      if (ensureDid && !this.nodeMap.has(ensureDid)) {
        const target = cluster.members.find((m) => m.did === ensureDid);
        if (target) {
          const outerR = Math.max(128, (cluster.unpackRadius || 160) - 24);
          const angle = Math.random() * Math.PI * 2;
          const { node, created } = this.upsertNode(
            {
              ...target,
              sharedConnections: Math.max(target.sharedConnections || 0, this.getSharedCount(target.did)),
              depth: cluster.depth,
              clusterId: cluster.did,
              clusterRingRadius: outerR,
              x: cluster.x + Math.cos(angle) * outerR,
              y: cluster.y + Math.sin(angle) * outerR,
            },
            { parentId: cluster.did, preservePosition: true },
          );
          this.addEdge(cluster.did, node.did, {
            kind: node.followedByRoot && node.followsRoot
              ? 'mutual'
              : node.followedByRoot
                ? 'following'
                : 'cluster-member',
          });
          cluster.unpackedSliceCount = (cluster.unpackedSliceCount || 0) + (created ? 1 : 0);
          this.reheat(0.35);
          return created ? [node] : [];
        }
      }
      return [];
    }

    cluster.unpacked = true;

    const sortedAll = [...cluster.members]
      .map((m) => ({ ...m, sharedConnections: Math.max(m.sharedConnections || 0, this.getSharedCount(m.did)) }))
      .sort(compareBySharedAndActivity);
    cluster.members = sortedAll;

    const maxSlice = GRAPH_LIMITS.MAX_UNPACK_PER_CLUSTER;
    const members = sortedAll.slice(0, maxSlice);
    if (ensureDid && !members.some((m) => m.did === ensureDid)) {
      const requested = sortedAll.find((m) => m.did === ensureDid);
      if (requested) {
        members[members.length - 1] = requested;
      }
    }

    cluster.unpackedSliceCount = members.length;
    cluster.unpackRadius = this.computeUnpackRadius(members.length);

    const count = members.length;
    const useDualRing = count > 10;
    const innerCount = useDualRing ? Math.min(7, Math.floor(count * 0.34)) : count;
    const outerCount = count - innerCount;
    const innerR = useDualRing ? 62 : 76;
    const outerR = Math.min(168, 128 + Math.max(0, count - 18) * 3.5);
    const baseAngle = -Math.PI / 2;

    const materialized = [];

    for (let i = 0; i < count; i += 1) {
      const m = members[i];
      const inInner = i < innerCount;
      const ringIdx = inInner ? i : i - innerCount;
      const ringTotal = inInner ? innerCount : outerCount;
      const ringR = inInner ? innerR : outerR;
      const angle = baseAngle + (ringIdx / Math.max(1, ringTotal)) * Math.PI * 2 + (inInner ? 0.2 : 0);

      const { node, created } = this.upsertNode(
        {
          ...m,
          depth: cluster.depth,
          clusterId: cluster.did,
          clusterRingRadius: ringR,
          x: cluster.x + Math.cos(angle) * ringR,
          y: cluster.y + Math.sin(angle) * ringR,
        },
        {
          parentId: cluster.did,
          preservePosition: true,
        },
      );

      this.addEdge(cluster.did, node.did, {
        kind: node.followedByRoot && node.followsRoot
          ? 'mutual'
          : node.followedByRoot
            ? 'following'
            : 'cluster-member',
      });

      if (created) {
        materialized.push(node);
      }
    }

    this.reheat(0.45);
    return materialized;
  }

  /**
   * Re-collapses an unpacked cluster back into a single Nebula Cluster orb while
   * saving every member's updated bio, counts, activity status, and last post losslessly.
   */
  collapseCluster(clusterDid, { protectedDids = new Set() } = {}) {
    const cluster = this.nodeMap.get(clusterDid);
    if (!cluster || !cluster.isCluster || !cluster.unpacked) return false;

    const memberNodes = this.nodes.filter((n) => !n.isCluster && n.clusterId === clusterDid);

    // Never collapse if any member is currently selected or has been extended to second-degree followers
    for (const n of memberNodes) {
      if (protectedDids.has(n.did) || n.expanded) {
        return false;
      }
    }

    const removedDids = new Set();
    const updatedByDid = new Map();

    for (const n of memberNodes) {
      removedDids.add(n.did);
      updatedByDid.set(n.did, {
        did: n.did,
        handle: n.handle,
        displayName: n.displayName,
        avatar: n.avatar,
        avatarFull: n.avatarFull,
        bio: n.bio,
        followersCount: n.followersCount,
        followsCount: n.followsCount,
        postsCount: n.postsCount,
        followedByRoot: n.followedByRoot,
        followsRoot: n.followsRoot,
        sharedConnections: Math.max(n.sharedConnections || 0, this.getSharedCount(n.did)),
        status: n.status,
        activityAt: n.activityAt,
        lastPost: n.lastPost,
      });
    }

    // Persist synced member telemetry back onto the cluster object
    cluster.members = cluster.members.map((m) => updatedByDid.get(m.did) || m);
    cluster.totalCount = cluster.members.length;
    cluster.unpacked = false;
    cluster.radius = this.computeClusterRadius(cluster.totalCount);

    // Prune materialized member nodes & their intra-cluster edges
    this.nodes = this.nodes.filter((n) => !removedDids.has(n.did));
    for (const did of removedDids) {
      this.nodeMap.delete(did);
    }

    const nextEdges = [];
    this.edgeKeys.clear();
    for (const edge of this.edges) {
      if (removedDids.has(edge.source) || removedDids.has(edge.target)) continue;
      nextEdges.push(edge);
      this.edgeKeys.add(`${edge.source}->${edge.target}:${edge.kind}`);
    }
    this.edges = nextEdges;

    this.reheat(0.32);
    return true;
  }

  removeNode(did) {
    if (!this.nodeMap.has(did)) return;
    this.nodeMap.delete(did);
    this.nodes = this.nodes.filter((n) => n.did !== did);
    const nextEdges = [];
    this.edgeKeys.clear();
    for (const edge of this.edges) {
      if (edge.source === did || edge.target === did) continue;
      nextEdges.push(edge);
      this.edgeKeys.add(`${edge.source}->${edge.target}:${edge.kind}`);
    }
    this.edges = nextEdges;
  }

  addEdge(sourceDid, targetDid, { kind = 'follower' } = {}) {
    if (!sourceDid || !targetDid || sourceDid === targetDid) return false;
    const key = `${sourceDid}->${targetDid}:${kind}`;
    if (this.edgeKeys.has(key)) return false;

    this.edgeKeys.add(key);
    this.edges.push({
      source: sourceDid,
      target: targetDid,
      kind,
    });
    return true;
  }

  markExpanded(did, { cursor = null, loadedCount = 0 } = {}) {
    const node = this.nodeMap.get(did);
    if (!node || node.isCluster) return;
    node.expanded = true;
    node.followersCursor = cursor;
    node.loadedFollowerCount = loadedCount;

    // Detach from any cluster mini-ring so the expanded hub can glide outward cleanly
    if (node.clusterId) {
      const distFromOrigin = Math.hypot(node.x, node.y) || ORBIT_RADII.CLUSTER_OUTER;
      node.expandedOrbit = Math.max(ORBIT_RADII.EXPANDED_HUB, distFromOrigin + 220);
      node.clusterId = null;
      node.clusterRingRadius = null;
      const root = this.nodes.find((n) => n.isRoot);
      if (root) node.parentId = root.did;
    } else if (!node.isRoot) {
      node.expandedOrbit = ORBIT_RADII.EXPANDED_HUB;
    }

    node.radius = this.computeNodeRadius(node);
    node.targetOrbit = this.computeTargetOrbit(node);
    node.mass = node.isRoot ? 8 : 2.6;
  }

  /**
   * Live-updates whether the central root star follows `did` (e.g. when the logged-in
   * user follows or unfollows an account while viewing their own constellation).
   */
  setFollowedByRoot(did, isFollowing) {
    const flag = Boolean(isFollowing);
    const root = this.nodes.find((n) => n.isRoot);
    const node = this.nodeMap.get(did);

    if (node && !node.isCluster && !node.isRoot) {
      node.followedByRoot = flag;
      node.radius = this.computeNodeRadius(node);
      node.targetOrbit = this.computeTargetOrbit(node);

      const newEdgeKind = node.followedByRoot && node.followsRoot
        ? 'mutual'
        : node.followedByRoot
          ? 'following'
          : node.clusterId
            ? 'cluster-member'
            : 'follower';

      this.edgeKeys.clear();
      for (const edge of this.edges) {
        if (
          edge.target === did &&
          ((root && edge.source === root.did) || (node.clusterId && edge.source === node.clusterId))
        ) {
          edge.kind = newEdgeKind;
        }
        this.edgeKeys.add(`${edge.source}->${edge.target}:${edge.kind}`);
      }
    }

    for (const cluster of this.nodes) {
      if (!cluster.isCluster || !Array.isArray(cluster.members)) continue;
      for (const m of cluster.members) {
        if (m.did === did) {
          m.followedByRoot = flag;
        }
      }
    }

    this.reheat(0.35);
  }

  findClusterContaining(did) {
    for (const node of this.nodes) {
      if (node.isCluster && node.members.some((m) => m.did === did)) {
        return node;
      }
    }
    return null;
  }

  /**
   * Returns a deduplicated list of ALL loaded accounts (both unpacked stars and collapsed cluster members)
   * ordered by shared connections (desc), then activity (desc).
   */
  getAllLoadedAccounts() {
    const byDid = new Map();
    for (const node of this.nodes) {
      if (!node.isCluster) {
        const sc = Math.max(node.sharedConnections || 0, this.getSharedCount(node.did));
        node.sharedConnections = sc;
        byDid.set(node.did, node);
      }
    }
    for (const node of this.nodes) {
      if (node.isCluster && node.members.length) {
        for (const m of node.members) {
          if (!byDid.has(m.did)) {
            byDid.set(m.did, {
              ...m,
              sharedConnections: Math.max(m.sharedConnections || 0, this.getSharedCount(m.did)),
              isRoot: false,
              isCluster: false,
              inCollapsedCluster: !node.unpacked,
              clusterLabel: node.label,
            });
          }
        }
      }
    }
    return [...byDid.values()].sort(compareBySharedAndActivity);
  }

  getGraphSummary() {
    const loadedDids = new Set();
    const mutualDids = new Set();
    const followingOnlyDids = new Set();
    const followerOnlyDids = new Set();
    let materializedStars = 0;
    let totalClusters = 0;
    let unpackedClusters = 0;
    let unchartedCount = 0;

    const recordAccount = (acc) => {
      if (!acc?.did || acc.isRoot) return;
      loadedDids.add(acc.did);
      if (acc.followedByRoot && acc.followsRoot) {
        mutualDids.add(acc.did);
        followingOnlyDids.delete(acc.did);
        followerOnlyDids.delete(acc.did);
      } else if (acc.followedByRoot && !mutualDids.has(acc.did)) {
        followingOnlyDids.add(acc.did);
      } else if (!mutualDids.has(acc.did) && !followingOnlyDids.has(acc.did)) {
        followerOnlyDids.add(acc.did);
      }
    };

    for (const node of this.nodes) {
      if (node.isCluster) {
        totalClusters += 1;
        if (node.unpacked) unpackedClusters += 1;
        if (node.clusterKind === 'uncharted') {
          unchartedCount += node.totalCount || 0;
        } else {
          for (const m of node.members) recordAccount(m);
        }
      } else {
        materializedStars += 1;
        recordAccount(node);
      }
    }

    const totalAccounts = loadedDids.size + unchartedCount;
    return {
      totalAccounts,
      totalFollowers: totalAccounts,
      loadedFollowers: loadedDids.size,
      loadedAccounts: loadedDids.size,
      unchartedCount,
      materializedStars,
      totalClusters,
      unpackedClusters,
      mutualCount: mutualDids.size,
      followingOnlyCount: followingOnlyDids.size,
      followerOnlyCount: followerOnlyDids.size,
    };
  }

  isActive() {
    if (this.draggedNodeId) return true;
    if (this.alpha > this.alphaMin) return true;
    if (!this.motionPaused && !this.reducedMotion && this.nodes.length > 1) return true;
    return false;
  }

  preSettle(iterations = 45) {
    const prevReduced = this.reducedMotion;
    const prevPaused = this.motionPaused;
    this.reducedMotion = true;
    this.motionPaused = false;
    this.alpha = 0.85;
    for (let i = 0; i < iterations; i += 1) {
      this.step(1 / 60);
    }
    this.alpha = 0;
    for (const node of this.nodes) {
      node.vx = 0;
      node.vy = 0;
    }
    this.reducedMotion = prevReduced;
    this.motionPaused = prevPaused;
  }

  step(dtSeconds) {
    const n = this.nodes.length;
    if (n === 0) return false;

    const dt = Math.min(dtSeconds, 0.033);
    const shouldSimulateForces = this.alpha > this.alphaMin || this.draggedNodeId !== null;
    const shouldSwirl = !this.motionPaused && !this.reducedMotion && n > 1;

    if (!shouldSimulateForces && !shouldSwirl) {
      return false;
    }

    for (let i = 0; i < n; i += 1) {
      this.nodes[i].fx = 0;
      this.nodes[i].fy = 0;
    }

    if (shouldSimulateForces) {
      const alpha = Math.max(this.alpha, this.draggedNodeId ? 0.2 : 0);

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < n; i += 1) {
        const node = this.nodes[i];
        if (node.x < minX) minX = node.x;
        if (node.y < minY) minY = node.y;
        if (node.x > maxX) maxX = node.x;
        if (node.y > maxY) maxY = node.y;
      }

      const cx = (minX + maxX) * 0.5;
      const cy = (minY + maxY) * 0.5;
      const halfSize = Math.max(maxX - minX, maxY - minY, 240) * 0.55;
      const tree = new QuadNode(cx, cy, halfSize);

      for (let i = 0; i < n; i += 1) {
        tree.insert(this.nodes[i]);
      }

      // Barnes-Hut repulsion
      for (let i = 0; i < n; i += 1) {
        const node = this.nodes[i];
        if (node.isRoot || node.did === this.draggedNodeId) continue;
        const strength = node.isCluster ? this.repulsionStrength * 1.9 : node.clusterId ? this.repulsionStrength * 0.45 : this.repulsionStrength;
        tree.applyForce(node, strength, this.theta);
      }

      // Radial orbital springs
      for (let i = 0; i < n; i += 1) {
        const node = this.nodes[i];
        if (node.did === this.draggedNodeId) continue;

        if (node.isRoot) {
          node.fx += -node.x * 0.16;
          node.fy += -node.y * 0.16;
          continue;
        }

        const anchor = (node.parentId && this.nodeMap.get(node.parentId)) || null;
        const ax = anchor ? anchor.x : 0;
        const ay = anchor ? anchor.y : 0;

        let dx = node.x - ax;
        let dy = node.y - ay;
        let dist = Math.hypot(dx, dy);
        if (dist < 0.01) {
          dx = 1;
          dy = 0;
          dist = 1;
        }

        const desiredR = node.targetOrbit;
        const radialDiff = desiredR - dist;
        const radialK = node.clusterId ? 0.22 : node.isCluster ? 0.14 : node.depth === 1 ? 0.12 : 0.16;
        node.fx += (dx / dist) * radialDiff * radialK;
        node.fy += (dy / dist) * radialDiff * radialK;

        if (!node.isCluster && !node.clusterId && node.depth >= 2 && anchor && !anchor.isRoot && !anchor.isCluster) {
          const hubDist = Math.hypot(anchor.x, anchor.y) || 1;
          node.fx += (anchor.x / hubDist) * 0.85;
          node.fy += (anchor.y / hubDist) * 0.85;
        }
      }

      // Edge springs
      for (let i = 0; i < this.edges.length; i += 1) {
        const edge = this.edges[i];
        const a = this.nodeMap.get(edge.source);
        const b = this.nodeMap.get(edge.target);
        if (!a || !b) continue;

        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy) || 1;
        const ideal = b.targetOrbit || ORBIT_RADII.SUB_MOON;
        const stretch = dist - ideal;
        const k = edge.kind === 'cluster-member' ? 0.04 : edge.kind === 'mutual' ? 0.012 : 0.022;
        const fx = (dx / dist) * stretch * k;
        const fy = (dy / dist) * stretch * k;

        if (!a.isRoot && a.did !== this.draggedNodeId && !(a.isCluster && edge.kind === 'cluster-member')) {
          a.fx += fx * 0.2;
          a.fy += fy * 0.2;
        }
        if (!b.isRoot && b.did !== this.draggedNodeId) {
          b.fx -= fx * 0.8;
          b.fy -= fy * 0.8;
        }
      }

      const timeScale = dt * 60;
      const damp = Math.pow(this.velocityDecay, timeScale);

      for (let i = 0; i < n; i += 1) {
        const node = this.nodes[i];
        if (node.did === this.draggedNodeId) {
          node.vx = 0;
          node.vy = 0;
          continue;
        }

        node.vx = (node.vx + node.fx * alpha * timeScale) * damp;
        node.vy = (node.vy + node.fy * alpha * timeScale) * damp;

        const speed = Math.hypot(node.vx, node.vy);
        if (speed > 26) {
          node.vx = (node.vx / speed) * 26;
          node.vy = (node.vy / speed) * 26;
        }

        node.x += node.vx * timeScale;
        node.y += node.vy * timeScale;
      }

      this.#resolveCollisions();

      if (!this.draggedNodeId) {
        this.alpha *= (1 - this.alphaDecay * timeScale);
        if (this.alpha < this.alphaMin) {
          this.alpha = 0;
        }
      }
    }

    // Gentle orbital drift (pause cluster-level drift when any cluster is unpacked so zoomed-in clicks stay rock-steady)
    if (shouldSwirl) {
      const anyUnpacked = this.nodes.some((node) => node.isCluster && node.unpacked);
      const baseAngleStep = this.swirlSpeed * dt;

      for (let i = 0; i < n; i += 1) {
        const node = this.nodes[i];
        if (node.isRoot || node.did === this.draggedNodeId || node.did === this.hoveredNodeId) {
          continue;
        }
        if (node.expanded) continue;
        if (node.isCluster && (node.unpacked || anyUnpacked)) continue;

        const anchor = (node.parentId && this.nodeMap.get(node.parentId)) || null;
        const ax = anchor ? anchor.x : 0;
        const ay = anchor ? anchor.y : 0;
        const dx = node.x - ax;
        const dy = node.y - ay;

        const angularRate = node.isCluster
          ? baseAngleStep * 0.45
          : node.clusterId
            ? baseAngleStep * 0.85
            : node.depth === 1
              ? (node.followedByRoot ? baseAngleStep * 1.05 : baseAngleStep * 0.68)
              : baseAngleStep * 1.2;

        const theta = angularRate * (node.depth === 1 && !node.clusterId ? 1 : node.orbitDir);
        const cos = Math.cos(theta);
        const sin = Math.sin(theta);

        node.x = ax + dx * cos - dy * sin;
        node.y = ay + dx * sin + dy * cos;
      }
    }

    return true;
  }

  #resolveCollisions() {
    const cellSize = 180;
    const grid = new Map();
    const n = this.nodes.length;

    for (let i = 0; i < n; i += 1) {
      const node = this.nodes[i];
      const gx = Math.floor(node.x / cellSize);
      const gy = Math.floor(node.y / cellSize);
      const key = `${gx},${gy}`;
      let bucket = grid.get(key);
      if (!bucket) {
        bucket = [];
        grid.set(key, bucket);
      }
      bucket.push(node);
    }

    for (let i = 0; i < n; i += 1) {
      const a = this.nodes[i];
      const gx = Math.floor(a.x / cellSize);
      const gy = Math.floor(a.y / cellSize);

      for (let ox = -1; ox <= 1; ox += 1) {
        for (let oy = -1; oy <= 1; oy += 1) {
          const bucket = grid.get(`${gx + ox},${gy + oy}`);
          if (!bucket) continue;

          for (let j = 0; j < bucket.length; j += 1) {
            const b = bucket[j];
            if (b.did <= a.did) continue;

            // Unpacked cluster zone wraps its own members; do not push own members outside
            if ((a.isCluster && b.clusterId === a.did) || (b.isCluster && a.clusterId === b.did)) {
              continue;
            }

            const rA = a.isCluster && a.unpacked ? a.unpackRadius : a.radius;
            const rB = b.isCluster && b.unpacked ? b.unpackRadius : b.radius;
            const pad = a.isCluster || b.isCluster ? 26 : 19;
            const minDist = rA + rB + pad;

            let dx = b.x - a.x;
            let dy = b.y - a.y;
            let distSq = dx * dx + dy * dy;

            if (distSq < minDist * minDist) {
              if (distSq < 0.01) {
                dx = 1;
                dy = 0;
                distSq = 1;
              }
              const dist = Math.sqrt(distSq);
              const overlap = (minDist - dist) * 0.5;
              const nx = dx / dist;
              const ny = dy / dist;

              const aPinned = a.isRoot || a.did === this.draggedNodeId;
              const bPinned = b.isRoot || b.did === this.draggedNodeId;

              if (!aPinned && !bPinned) {
                a.x -= nx * overlap;
                a.y -= ny * overlap;
                b.x += nx * overlap;
                b.y += ny * overlap;
              } else if (aPinned && !bPinned) {
                b.x += nx * overlap * 2;
                b.y += ny * overlap * 2;
              } else if (!aPinned && bPinned) {
                a.x -= nx * overlap * 2;
                a.y -= ny * overlap * 2;
              }
            }
          }
        }
      }
    }
  }

  exportSnapshot() {
    const root = this.nodes.find((n) => n.isRoot);
    if (!root) return null;

    // Sync any currently unpacked member updates onto their parent cluster's members list too
    const liveByDid = new Map();
    for (const n of this.nodes) {
      if (!n.isCluster) liveByDid.set(n.did, n);
    }

    const summary = this.getGraphSummary();

    return {
      id: root.did,
      rootHandle: root.handle,
      rootDisplayName: root.displayName,
      rootAvatar: root.avatar,
      totalFollowerCount: summary.totalFollowers,
      mutualCount: summary.mutualCount,
      nodes: this.nodes.map((n) => {
        if (n.isCluster) {
          return {
            did: n.did,
            isCluster: true,
            clusterKind: n.clusterKind,
            unchartedKind: n.unchartedKind,
            label: n.label,
            totalCount: n.totalCount,
            unpacked: n.unpacked,
            depth: n.depth,
            parentId: n.parentId,
            members: n.members.map((m) => {
              const live = liveByDid.get(m.did) || m;
              const sharedDids = this.getSharedDids(live.did).slice(0, 60);
              return {
                did: live.did,
                handle: live.handle,
                displayName: live.displayName,
                avatar: live.avatar,
                avatarFull: live.avatarFull,
                bio: live.bio,
                followersCount: live.followersCount,
                followsCount: live.followsCount,
                postsCount: live.postsCount,
                followedByRoot: live.followedByRoot,
                followsRoot: live.followsRoot,
                sharedConnections: Math.max(live.sharedConnections || 0, sharedDids.length),
                sharedDids,
                status: live.status,
                activityAt: live.activityAt,
                lastPost: live.lastPost,
              };
            }),
            x: Math.round(n.x * 10) / 10,
            y: Math.round(n.y * 10) / 10,
          };
        }

        return {
          did: n.did,
          isCluster: false,
          handle: n.handle,
          displayName: n.displayName,
          avatar: n.avatar,
          avatarFull: n.avatarFull,
          bio: n.bio,
          followersCount: n.followersCount,
          followsCount: n.followsCount,
          postsCount: n.postsCount,
          isRoot: n.isRoot,
          depth: n.depth,
          parentId: n.parentId,
          clusterId: n.clusterId,
          clusterRingRadius: n.clusterRingRadius,
          expandedOrbit: n.expandedOrbit,
          followedByRoot: n.followedByRoot,
          followsRoot: n.followsRoot,
          sharedConnections: Math.max(n.sharedConnections || 0, this.getSharedCount(n.did)),
          sharedDids: this.getSharedDids(n.did).slice(0, 60),
          expanded: n.expanded,
          followersCursor: n.followersCursor,
          loadedFollowerCount: n.loadedFollowerCount,
          followsCursor: n.followsCursor,
          loadedFollowsCount: n.loadedFollowsCount,
          status: n.status,
          activityAt: n.activityAt,
          lastPost: n.lastPost,
          x: Math.round(n.x * 10) / 10,
          y: Math.round(n.y * 10) / 10,
        };
      }),
      edges: this.edges.map((e) => ({
        source: e.source,
        target: e.target,
        kind: e.kind,
      })),
    };
  }
}
