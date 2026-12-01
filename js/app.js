import {
  ActivityScheduler,
  SharedConnectionScanner,
  fetchFollowersPaginated,
  fetchFollowsPaginated,
  fetchProfile,
  fetchRootFollowingSet,
  fetchRootRelationshipSets,
} from './atproto.js';
import { AuthClient } from './auth.js';
import { GRAPH_LIMITS, ZOOM_LOD, getNetworkProfile } from './config.js';
import { OrbitalPhysics, getRelationKind } from './physics.js';
import { SpaceRenderer } from './renderer.js';
import {
  deleteSavedGraph,
  listSavedGraphs,
  loadGraphSnapshot,
  saveGraphSnapshot,
} from './storage.js';
import { UIController } from './ui.js';
import {
  STATUS_META,
  announceAssertive,
  announcePolite,
  compareBySharedAndActivity,
  isValidHandleOrDid,
  normalizeHandle,
  yieldToMain,
} from './utils.js';

function rankedClusterLabel(members, prefix, index, totalGroups) {
  let minShared = Infinity;
  let maxShared = 0;
  let activeCount = 0;

  for (const m of members) {
    const s = typeof m.sharedConnections === 'number' ? m.sharedConnections : 0;
    if (s < minShared) minShared = s;
    if (s > maxShared) maxShared = s;
    if (m.status === 'active') activeCount += 1;
  }

  const slot = totalGroups > 1 ? `${prefix} #${index + 1}` : prefix;
  if (maxShared > 0) {
    const range = minShared === maxShared ? `${maxShared}` : `${minShared}–${maxShared}`;
    return `${slot} · ${range} shared`;
  }
  if (activeCount > 0 && activeCount >= Math.ceil(members.length * 0.5)) {
    return `${slot} · Active`;
  }
  return slot;
}

function dynamicClusterSize(groupCount, baseSize, kind) {
  const maxOrbs = GRAPH_LIMITS.MAX_ORBS_PER_RING[kind] || 14;
  return Math.max(baseSize, Math.ceil(groupCount / maxOrbs));
}

function chunkMembers(sortedList, targetSize) {
  if (!sortedList.length) return [];
  const chunks = [];
  for (let i = 0; i < sortedList.length; i += targetSize) {
    chunks.push(sortedList.slice(i, i + targetSize));
  }
  if (chunks.length > 1 && chunks[chunks.length - 1].length < 6) {
    const tail = chunks.pop();
    chunks[chunks.length - 1].push(...tail);
  }
  return chunks;
}

function sampleEvenly(list, count) {
  if (list.length <= count) return list;
  const out = [];
  const step = list.length / count;
  for (let i = 0; i < count; i += 1) {
    out.push(list[Math.floor(i * step)]);
  }
  return out;
}

class DeepSkyApp {
  constructor() {
    this.rootDid = null;
    this.selectedDid = null;
    this.expandingDids = new Set();
    this.followBusyDids = new Set();
    this.followCheckFailedDids = new Set();
    this.followErrors = new Map();
    this.lastViewerDid = null;
    this.streamingClusters = new Set();
    this.deepProbedDids = new Set();
    this.rootNeighborhoodDids = new Set();
    this.handleByDid = new Map();
    this.coreAnchorDids = [];
    this.clusterSeq = 0;
    this.activeSearchController = null;
    this.saveTimer = null;
    this.rerankTimer = null;
    this.lastDirectoryFilter = { query: '', relation: 'all' };

    this.auth = new AuthClient({
      onSessionChange: (session) => this.#handleSessionChange(session),
    });

    this.physics = new OrbitalPhysics();
    this.activityScheduler = new ActivityScheduler((did, result) => {
      this.#handleActivityResult(did, result);
    });

    this.sharedScanner = new SharedConnectionScanner({
      onPairHits: (actorDid, connectedOthers) => {
        let changed = false;
        for (const otherDid of connectedOthers) {
          if (this.physics.recordSharedPair(actorDid, otherDid)) {
            changed = true;
          }
        }
        if (changed) {
          if (
            this.selectedDid &&
            (this.selectedDid === actorDid || connectedOthers.includes(this.selectedDid))
          ) {
            this.#refreshSelectedPanel();
          }
          this.#scheduleRerank(650);
          this.#scheduleSave(1400);
        }
      },
      onProgress: (done, total) => {
        if (total >= 8 && done < total) {
          const pct = Math.min(99, Math.round((done / total) * 100));
          this.ui.showProgress(`Ordering by shared connections (${pct}%)…`);
        }
      },
      onDone: () => {
        this.ui.hideProgress();
        this.#rerankClustersAndRings();
        this.#refreshHud();
        this.#refreshSelectedPanel();
        if (this.ui.els.directoryDialog.open) {
          this.#openDirectory(this.lastDirectoryFilter);
        }
        this.#scheduleSave(400);
      },
    });

    this.ui = new UIController({
      onSearch: (handle) => this.loadConstellation(handle),
      onLoadSaved: (id, handle) => this.loadSavedById(id, handle),
      onDeleteSaved: (id) => this.removeSaved(id),
      onOpenHistory: () => this.refreshSavedList(),
      onOpenDirectory: (filter) => this.#openDirectory(filter),
      onFilterDirectory: (filter) => this.#openDirectory(filter),
      onInspectFromTable: (did) => this.#inspectAccountByDid(did),
      onZoomIn: () => this.renderer.zoomBy(1.28),
      onZoomOut: () => this.renderer.zoomBy(1 / 1.28),
      onResetView: () => this.renderer.fitToGraph({ panelOpen: this.ui.isPanelOpen() }),
      onToggleMotion: () => this.toggleMotion(),
      onClosePanel: () => {
        this.selectedDid = null;
        this.renderer.setSelected(null);
      },
      onExtendFollowers: (did) => this.extendNodeFollowers(did, { loadMore: true }),
      onToggleFollow: (did) => this.#handleToggleFollow(did),
      onSignIn: (creds) => this.#handleSignIn(creds),
      onSignOut: () => this.#handleSignOut(),
      onOpenMyGalaxy: () => this.#handleOpenMyGalaxy(),
      onRecenterRoot: (did) => {
        const node = this.physics.getNode(did);
        if (node && !node.isCluster) {
          const target = node.handle && node.handle !== 'handle.invalid' ? node.handle : node.did;
          this.ui.setInputValue(target);
          this.loadConstellation(target);
        }
      },
      onNetworkChange: (online) => {
        if (online) {
          this.#queueUncheckedActivity();
          if (this.selectedDid && this.auth.isSignedIn()) {
            this.#ensureFollowStatusChecked(this.selectedDid);
          }
        }
        this.#refreshSelectedPanel();
      },
    });

    this.lastViewerDid = this.auth.getSession()?.did || null;
    this.ui.renderAuthState(this.auth.getSession());

    const canvas = document.getElementById('space-canvas');
    this.renderer = new SpaceRenderer(canvas, this.physics, {
      onSelectNode: (node) => this.handleSelectNode(node),
      onSelectCluster: (cluster) => this.handleSelectCluster(cluster),
      onHoverNode: (node, sx, sy) => this.ui.updateHoverTooltip(node, sx, sy),
      onViewportChange: (view) => this.#handleViewportChange(view),
      onNodeMoved: () => this.#scheduleSave(),
      onResetView: () => this.renderer.fitToGraph({ panelOpen: this.ui.isPanelOpen() }),
      onToggleMotion: () => this.toggleMotion(),
      onKeyboardFocusNode: (node) => {
        if (node.isCluster) {
          announcePolite(`${node.label}, ${node.totalCount} accounts. Press Enter to zoom in and unpack.`);
          return;
        }
        const status = STATUS_META[node.status] || STATUS_META.unknown;
        const rel = getRelationKind(node);
        const sharedText = node.sharedConnections > 0 ? `, ${node.sharedConnections} shared connections` : '';
        const relText = rel === 'mutual' ? ', mutual follow' : rel === 'following' ? ', following' : '';
        announcePolite(`${node.displayName}, @${node.handle}, ${status.label}${sharedText}${relText}. Press Enter to inspect.`);
      },
    });

    this.#syncReducedMotionMedia();
    this.#registerServiceWorker();
    this.#boot();
  }

  #syncReducedMotionMedia() {
    const mq = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (!mq) return;
    const apply = (matches) => {
      this.physics.setReducedMotion(matches);
      this.ui.updateMotionButton(this.physics.motionPaused || matches);
      this.renderer.requestFrame();
    };
    apply(mq.matches);
    mq.addEventListener?.('change', (e) => apply(e.matches));
  }

  async #registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    const hadController = Boolean(navigator.serviceWorker.controller);
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloaded) return;
      const params = new URLSearchParams(window.location.search);
      if (params.has('code') || params.has('oauth_start')) return;
      reloaded = true;
      window.location.reload();
    });
    try {
      await navigator.serviceWorker.register('./sw.js', { scope: './' });
    } catch (err) {
      console.warn('Service worker registration skipped:', err);
    }
  }

  async #boot() {
    const bootParams = new URLSearchParams(window.location.search);
    const hasOAuthCallback = bootParams.has('state') && (bootParams.has('code') || bootParams.has('error'));
    if (hasOAuthCallback) {
      this.ui.showProgress('Completing ATProto sign-in…');
    }

    const authBoot = await this.auth.init();
    if (hasOAuthCallback) {
      this.ui.hideProgress();
    }

    if (authBoot.action === 'resume_oauth_start' && authBoot.identifier) {
      this.ui.showProgress('Redirecting to your ATProto server…');
      const redirected = await this.#handleSignIn({ identifier: authBoot.identifier, openOnError: true });
      if (redirected) return;
    }

    if (authBoot.action === 'signed_in' && authBoot.session) {
      announcePolite(`Signed in as @${authBoot.session.handle}.`);
    } else if (authBoot.action === 'callback_error' && authBoot.error) {
      this.ui.openAuthDialog({ error: authBoot.error });
      announceAssertive(authBoot.error);
    }

    await this.refreshSavedList();

    const params = new URLSearchParams(window.location.search);
    const initialHandle = normalizeHandle(params.get('handle') || '');
    if (initialHandle && isValidHandleOrDid(initialHandle)) {
      this.ui.setInputValue(initialHandle);
      await this.loadConstellation(initialHandle);
    }
  }

  async refreshSavedList() {
    const saved = await listSavedGraphs();
    this.ui.renderSavedGraphs(saved);
    return saved;
  }

  toggleMotion() {
    const nextPaused = !this.physics.motionPaused;
    this.physics.setMotionPaused(nextPaused);
    this.ui.updateMotionButton(nextPaused);
    this.renderer.requestFrame();
    announcePolite(nextPaused ? 'Orbital motion paused' : 'Orbital motion resumed');
  }

  getRootNode() {
    return this.rootDid ? this.physics.getNode(this.rootDid) : null;
  }

  #refreshHud() {
    this.ui.updateGraphStats(this.physics.getGraphSummary());
  }

  #resolveSharedHandles(did) {
    const sharedDids = this.physics.getSharedDids(did);
    const handles = [];
    for (const d of sharedDids) {
      const h = this.handleByDid.get(d);
      if (h && h !== 'handle.invalid') {
        handles.push(h);
      }
      if (handles.length >= 4) break;
    }
    return handles;
  }

  #refreshSelectedPanel(extra = {}) {
    if (!this.selectedDid) return;
    const node = this.physics.getNode(this.selectedDid);
    if (!node || node.isCluster) return;
    node.sharedConnections = Math.max(node.sharedConnections || 0, this.physics.getSharedCount(node.did));
    const viewerSession = this.auth.getSession();
    const cachedFollow = this.auth.getCachedFollowState(node.did);
    const viewerFollowState = {
      ...cachedFollow,
      failed: !cachedFollow.known && this.followCheckFailedDids.has(node.did),
    };
    this.ui.renderControlPanel(node, this.getRootNode(), {
      isExpanding: this.expandingDids.has(node.did),
      sharedHandles: this.#resolveSharedHandles(node.did),
      viewerSession,
      viewerFollowState,
      followBusy: this.followBusyDids.has(node.did),
      followError: this.followErrors.get(node.did) || '',
      ...extra,
    });
  }

  #handleSessionChange(session) {
    if (!this.ui) return;
    const nextDid = session?.did || null;
    const identityChanged = nextDid !== this.lastViewerDid;
    this.lastViewerDid = nextDid;

    this.ui.renderAuthState(session);
    if (!identityChanged) return;

    this.followCheckFailedDids.clear();
    this.followErrors.clear();

    if (this.selectedDid) {
      this.#refreshSelectedPanel();
      if (nextDid && this.selectedDid !== nextDid) {
        this.#ensureFollowStatusChecked(this.selectedDid, { force: true });
      }
    }
  }

  async #handleSignIn({ identifier, openOnError = false }) {
    this.ui.setAuthSubmitting(true);
    try {
      const currentHandle = this.getRootNode()?.handle || '';
      await this.auth.beginOAuthSignIn(identifier, { currentHandle });
      // Navigation to Authorization Server (or 127.0.0.1 loopback handoff) is now in progress.
      return true;
    } catch (err) {
      const msg = err?.message || 'Could not start ATProto OAuth sign-in. Check your handle or server URL.';
      this.ui.hideProgress();
      this.ui.setAuthSubmitting(false);
      if (openOnError) {
        this.ui.openAuthDialog({ error: msg });
      } else {
        this.ui.showAuthError(msg);
      }
      announceAssertive(msg);
      return false;
    }
  }

  async #handleSignOut() {
    await this.auth.signOut();
    announcePolite('Signed out of Bluesky.');
  }

  #handleOpenMyGalaxy() {
    const session = this.auth.getSession();
    if (!session?.handle) return;
    this.ui.setInputValue(session.handle);
    this.loadConstellation(session.handle);
  }

  async #ensureFollowStatusChecked(did, { force = false } = {}) {
    if (!this.auth.isSignedIn() || !did || did === this.auth.getSession()?.did) return;
    this.followCheckFailedDids.delete(did);
    if (force && this.selectedDid === did) {
      this.#refreshSelectedPanel();
    }
    const result = await this.auth.checkFollowStatus(did, { force });
    if (result.failed) {
      this.followCheckFailedDids.add(did);
    } else {
      this.followCheckFailedDids.delete(did);
    }
    if (this.selectedDid === did) {
      this.#refreshSelectedPanel();
    }
  }

  async #handleToggleFollow(did) {
    if (!did || !this.auth.isSignedIn() || this.followBusyDids.has(did)) return;
    const session = this.auth.getSession();
    if (did === session?.did) return;

    const currentState = this.auth.getCachedFollowState(did);
    if (!currentState.known) {
      await this.#ensureFollowStatusChecked(did, { force: true });
      return;
    }

    const node = this.physics.getNode(did);
    const handleLabel = node?.handle && node.handle !== 'handle.invalid' ? `@${node.handle}` : did;
    const wasFollowing = currentState.following;

    this.followBusyDids.add(did);
    this.followErrors.delete(did);
    this.#refreshSelectedPanel();

    try {
      if (wasFollowing) {
        await this.auth.unfollow(did);
      } else {
        await this.auth.follow(did);
      }

      const nowFollowing = !wasFollowing;

      if (node && !node.isCluster && typeof node.followersCount === 'number') {
        node.followersCount = Math.max(0, node.followersCount + (nowFollowing ? 1 : -1));
      }

      // If the signed-in user is viewing their own galaxy, live-sync the star's ring, orbit & HUD count!
      if (session?.did && session.did === this.rootDid) {
        this.physics.setFollowedByRoot(did, nowFollowing);
        const root = this.getRootNode();
        if (root && typeof root.followsCount === 'number') {
          root.followsCount = Math.max(0, root.followsCount + (nowFollowing ? 1 : -1));
        }
        this.#refreshHud();
        this.renderer.requestFrame();
        if (this.ui.els.directoryDialog.open) {
          this.#openDirectory(this.lastDirectoryFilter);
        }
        this.#scheduleSave(400);
      }

      announcePolite(nowFollowing ? `Now following ${handleLabel}.` : `Unfollowed ${handleLabel}.`);
    } catch (err) {
      const msg = err?.message || `Could not ${wasFollowing ? 'unfollow' : 'follow'} ${handleLabel}.`;
      if (err?.code === 'SESSION_EXPIRED') {
        this.ui.openAuthDialog({ error: msg });
      } else {
        this.followErrors.set(did, msg);
      }
      announceAssertive(msg);
    } finally {
      this.followBusyDids.delete(did);
      this.#refreshSelectedPanel();
    }
  }

  #indexAccounts(accounts) {
    for (const acc of accounts) {
      if (!acc?.did) continue;
      if (acc.handle) this.handleByDid.set(acc.did, acc.handle);
      if (acc.did !== this.rootDid) {
        this.rootNeighborhoodDids.add(acc.did);
      }
    }
  }

  async loadSavedById(id, handle) {
    const snap = await loadGraphSnapshot(id || handle);
    if (!snap) {
      this.ui.showFeedback('Could not find that cached constellation.');
      return;
    }
    this.ui.setInputValue(snap.rootHandle);
    await this.#hydrateSnapshot(snap, { fromOfflineFallback: !navigator.onLine });
  }

  async removeSaved(id) {
    await deleteSavedGraph(id);
    await this.refreshSavedList();
    announcePolite('Removed saved constellation.');
  }

  async loadConstellation(rawHandle) {
    const handle = normalizeHandle(rawHandle);
    if (!handle) return;

    this.activeSearchController?.abort();
    this.activeSearchController = new AbortController();
    const { signal } = this.activeSearchController;

    this.activityScheduler.reset();
    this.sharedScanner.reset();
    this.expandingDids.clear();
    this.streamingClusters.clear();
    this.deepProbedDids.clear();
    this.rootNeighborhoodDids.clear();
    this.handleByDid.clear();
    this.coreAnchorDids = [];
    this.clusterSeq = 0;
    this.ui.setSearching(true);
    this.ui.clearFeedback();
    this.ui.closePanel();

    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.set('handle', handle);
    window.history.replaceState({}, '', nextUrl);

    if (!navigator.onLine) {
      const cached = await loadGraphSnapshot(handle);
      this.ui.setSearching(false);
      if (cached) {
        await this.#hydrateSnapshot(cached, { fromOfflineFallback: true });
        return;
      }
      this.ui.showFeedback(`Offline: no cached constellation found for @${handle}. Open "Saved" to pick a cached galaxy.`);
      announceAssertive(`Offline and no cached constellation found for ${handle}.`);
      return;
    }

    this.ui.showProgress(`Locating @${handle} in deep space…`);

    try {
      const net = getNetworkProfile();

      const profile = await fetchProfile(handle, { signal });
      if (signal.aborted) return;

      let loadedFollowersNow = 0;
      let loadedFollowsNow = 0;
      const updateProgress = () => {
        this.ui.showProgress(
          `Charting @${profile.handle}: ${loadedFollowersNow} followers · ${loadedFollowsNow} following…`,
        );
      };

      const [followerResult, followsResult] = await Promise.all([
        fetchFollowersPaginated(profile.did, {
          maxCount: net.maxUpfrontFollowers,
          signal,
          onPage: ({ loaded }) => {
            loadedFollowersNow = loaded;
            updateProgress();
          },
        }),
        fetchFollowsPaginated(profile.did, {
          maxCount: net.maxUpfrontFollows,
          signal,
          onPage: ({ loaded }) => {
            loadedFollowsNow = loaded;
            updateProgress();
          },
        }),
      ]);
      if (signal.aborted) return;

      const accountByDid = new Map();

      for (const f of followerResult.followers) {
        if (f.did === profile.did) continue;
        accountByDid.set(f.did, {
          ...f,
          followsRoot: true,
          followedByRoot: false,
          sharedConnections: 0,
          status: 'unknown',
        });
      }

      for (const f of followsResult.follows) {
        if (f.did === profile.did) continue;
        const existing = accountByDid.get(f.did);
        if (existing) {
          existing.followedByRoot = true;
        } else {
          accountByDid.set(f.did, {
            ...f,
            followsRoot: false,
            followedByRoot: true,
            sharedConnections: 0,
            status: 'unknown',
          });
        }
      }

      // Recover true Mutuals on mega-accounts when either side hit its upfront pagination cap
      const relChecks = [];
      if (followsResult.cursor) {
        const followerOnlyDids = [...accountByDid.values()]
          .filter((a) => a.followsRoot && !a.followedByRoot)
          .slice(0, net.mutualCheckCap)
          .map((a) => a.did);
        if (followerOnlyDids.length) {
          relChecks.push(
            fetchRootRelationshipSets(profile.did, followerOnlyDids, { signal })
              .then(({ following }) => {
                for (const did of following) {
                  const acc = accountByDid.get(did);
                  if (acc) acc.followedByRoot = true;
                }
              })
              .catch(() => {}),
          );
        }
      }

      if (followerResult.cursor) {
        const followingOnlyDids = [...accountByDid.values()]
          .filter((a) => a.followedByRoot && !a.followsRoot)
          .slice(0, net.mutualCheckCap)
          .map((a) => a.did);
        if (followingOnlyDids.length) {
          relChecks.push(
            fetchRootRelationshipSets(profile.did, followingOnlyDids, { signal })
              .then(({ followedBy }) => {
                for (const did of followedBy) {
                  const acc = accountByDid.get(did);
                  if (acc) acc.followsRoot = true;
                }
              })
              .catch(() => {}),
          );
        }
      }

      if (relChecks.length) {
        this.ui.showProgress(`Verifying mutual connections for @${profile.handle}…`);
        await Promise.all(relChecks);
      }
      if (signal.aborted) return;

      const allAccounts = [...accountByDid.values()].sort(compareBySharedAndActivity);

      this.physics.clear();
      this.rootDid = profile.did;
      this.selectedDid = null;
      this.handleByDid.set(profile.did, profile.handle);
      this.#indexAccounts(allAccounts);

      const { node: rootNode } = this.physics.upsertNode({
        ...profile,
        isRoot: true,
        depth: 0,
        expanded: true,
        followersCursor: followerResult.cursor,
        loadedFollowerCount: followerResult.followers.length,
        followsCursor: followsResult.cursor,
        loadedFollowsCount: followsResult.follows.length,
      });

      const hasUnchartedFollowers = Boolean(followerResult.cursor);
      const hasUnchartedFollows = Boolean(followsResult.cursor);
      const useClusters =
        allAccounts.length > net.clusterThreshold || hasUnchartedFollowers || hasUnchartedFollows;

      if (useClusters) {
        this.#populateAccountClusters(rootNode, allAccounts, {
          targetSize: net.targetClusterSize,
          totalFollowersCount: profile.followersCount,
          totalFollowsCount: profile.followsCount,
          hasUnchartedFollowers,
          hasUnchartedFollows,
        });
      } else {
        const mutuals = allAccounts.filter((a) => a.followsRoot && a.followedByRoot);
        const followingOnly = allAccounts.filter((a) => !a.followsRoot && a.followedByRoot);
        const followerOnly = allAccounts.filter((a) => a.followsRoot && !a.followedByRoot);

        mutuals.forEach((a, idx) => {
          this.physics.upsertNode(
            { ...a, depth: 1 },
            { parentId: rootNode.did, spawnIndex: idx, spawnTotal: mutuals.length },
          );
          this.physics.addEdge(rootNode.did, a.did, { kind: 'mutual' });
        });

        followingOnly.forEach((a, idx) => {
          this.physics.upsertNode(
            { ...a, depth: 1 },
            { parentId: rootNode.did, spawnIndex: idx, spawnTotal: followingOnly.length },
          );
          this.physics.addEdge(rootNode.did, a.did, { kind: 'following' });
        });

        followerOnly.forEach((a, idx) => {
          this.physics.upsertNode(
            { ...a, depth: 1 },
            { parentId: rootNode.did, spawnIndex: idx, spawnTotal: followerOnly.length },
          );
          this.physics.addEdge(rootNode.did, a.did, { kind: 'follower' });
        });
      }

      if (this.physics.reducedMotion) {
        this.physics.preSettle(45);
      } else {
        this.physics.reheat(0.85);
      }

      this.ui.setWelcomeVisible(false);
      this.ui.hideProgress();
      this.#refreshHud();
      document.title = `@${profile.handle} | deepsky`;
      this.renderer.setSelected(null);
      this.renderer.fitToGraph({ panelOpen: false, instant: true });
      this.renderer.requestFrame();

      this.activityScheduler.enqueue(rootNode.did, 100);
      if (!useClusters) {
        for (const node of this.physics.nodes) {
          if (!node.isRoot && !node.isCluster) {
            const rel = getRelationKind(node);
            this.activityScheduler.enqueue(node.did, rel === 'mutual' ? 50 : rel === 'following' ? 35 : 20);
          }
        }
      }

      // Launch lightweight background shared-connection scanner across followers & core connections
      this.#startSharedConnectionScan(allAccounts);

      this.#scheduleSave(250);
      const summary = this.physics.getGraphSummary();
      announcePolite(
        useClusters
          ? `Loaded ${summary.totalAccounts} accounts for @${profile.handle} in ${summary.totalClusters} nebula clusters. Ordering followers by shared connections and activity.`
          : `Loaded constellation for @${profile.handle} with ${allAccounts.length} connected accounts.`,
      );
    } catch (err) {
      if (err?.name === 'AbortError') return;

      const cached = await loadGraphSnapshot(handle);
      if (cached) {
        await this.#hydrateSnapshot(cached, { fromOfflineFallback: true });
        this.ui.showFeedback('Showing cached constellation because live fetch failed.');
      } else {
        const msg = err?.message || `Could not load @${handle}.`;
        this.ui.showFeedback(msg);
        announceAssertive(msg);
      }
    } finally {
      this.ui.setSearching(false);
    }
  }

  #startSharedConnectionScan(allAccounts) {
    if (!navigator.onLine || allAccounts.length < 2) return;
    const net = getNetworkProfile();

    const mutualDids = allAccounts.filter((a) => a.followsRoot && a.followedByRoot).map((a) => a.did);
    const followingDids = allAccounts.filter((a) => !a.followsRoot && a.followedByRoot).map((a) => a.did);
    const followerDids = allAccounts.filter((a) => a.followsRoot && !a.followedByRoot).map((a) => a.did);

    // Core anchors for targeted single-star deep probes (up to 60: Mutuals first, then Following)
    this.coreAnchorDids = [...mutualDids, ...followingDids, ...followerDids].slice(0, 60);

    // Strictly prioritize Mutuals -> Following for probe anchors so mega-account scans
    // never get diluted by random brand-new signups out of millions of followers.
    const curatedPool = [...mutualDids, ...followingDids];
    const anchorPool = mutualDids.length >= 4
      ? mutualDids
      : curatedPool.length >= 4
        ? curatedPool
        : [...curatedPool, ...followerDids];
    const anchorDids = sampleEvenly(anchorPool, Math.min(net.sharedProbeAnchors, anchorPool.length));

    // Include curated Mutuals + top Following accounts alongside newest Followers within the tight target budget
    const curatedTargets = [...mutualDids, ...followingDids.slice(0, Math.min(90, Math.floor(net.sharedMaxTargets * 0.5)))];
    const targetDids = [...new Set([...curatedTargets, ...followerDids, ...followingDids])].slice(
      0,
      net.sharedMaxTargets,
    );

    if (anchorDids.length && targetDids.length) {
      this.sharedScanner.startMatrix(anchorDids, targetDids);
    }
  }

  #scheduleRerank(delayMs = 600) {
    clearTimeout(this.rerankTimer);
    this.rerankTimer = setTimeout(() => {
      this.#rerankClustersAndRings();
    }, delayMs);
  }

  /**
   * Re-bins collapsed root clusters & refreshes labels/angles so followers are cleanly
   * ordered by shared connections (desc), then activity (desc), starting at 12 o'clock.
   */
  #rerankClustersAndRings() {
    const root = this.getRootNode();
    if (!root) return;

    this.physics.syncSharedCountsToClusters();

    const rootClusters = this.physics.nodes.filter((n) => n.isCluster && n.parentId === root.did);
    if (rootClusters.length > 0) {
      const kinds = [
        { kind: 'mutual', prefix: 'Mutuals' },
        { kind: 'following', prefix: 'Following' },
        { kind: 'follower', prefix: 'Followers' },
      ];

      for (const { kind, prefix } of kinds) {
        const group = rootClusters.filter((c) => c.clusterKind === kind);
        if (!group.length) continue;

        const anyUnpacked = group.some((c) => c.unpacked);
        if (!anyUnpacked) {
          // Pool and re-bin cleanly by (sharedConnections desc, activity desc)
          const pooled = [];
          for (const c of group) {
            for (const m of c.members) {
              pooled.push({
                ...m,
                sharedConnections: Math.max(m.sharedConnections || 0, this.physics.getSharedCount(m.did)),
              });
            }
          }
          pooled.sort(compareBySharedAndActivity);

          const sizes = group.map((c) => c.members.length);
          let cursor = 0;
          for (let i = 0; i < group.length; i += 1) {
            const slice = i === group.length - 1
              ? pooled.slice(cursor)
              : pooled.slice(cursor, cursor + sizes[i]);
            cursor += slice.length;
            group[i].members = slice;
            group[i].totalCount = slice.length;
            group[i].label = rankedClusterLabel(slice, prefix, i, group.length);
            group[i].displayName = group[i].label;
            group[i].radius = this.physics.computeClusterRadius(slice.length);
          }
        } else {
          // Keep unpacked clusters stable in space, just sort each cluster's member list & refresh labels
          group.forEach((c, idx) => {
            c.members.sort(compareBySharedAndActivity);
            c.label = rankedClusterLabel(c.members, prefix, idx, group.length);
            c.displayName = c.label;
          });
        }
      }
    } else {
      // Non-clustered small galaxy: smoothly order direct stars clockwise from 12 o'clock
      const rings = [
        this.physics.nodes.filter((n) => !n.isRoot && !n.isCluster && n.depth === 1 && !n.expanded && getRelationKind(n) === 'mutual'),
        this.physics.nodes.filter((n) => !n.isRoot && !n.isCluster && n.depth === 1 && !n.expanded && getRelationKind(n) === 'following'),
        this.physics.nodes.filter((n) => !n.isRoot && !n.isCluster && n.depth === 1 && !n.expanded && getRelationKind(n) === 'follower'),
      ];
      for (const ring of rings) {
        if (ring.length < 2) continue;
        ring.sort(compareBySharedAndActivity);
        ring.forEach((node, idx) => {
          if (node.did === this.physics.draggedNodeId) return;
          const angle = -Math.PI / 2 + (idx / ring.length) * Math.PI * 2;
          node.x = Math.cos(angle) * node.targetOrbit;
          node.y = Math.sin(angle) * node.targetOrbit;
        });
      }
    }

    this.renderer.requestFrame();
  }

  #populateAccountClusters(
    parentNode,
    accounts,
    {
      targetSize = 26,
      totalFollowersCount = null,
      totalFollowsCount = null,
      hasUnchartedFollowers = false,
      hasUnchartedFollows = false,
      anchorCluster = null,
    } = {},
  ) {
    const mutuals = accounts
      .filter((a) => a.followedByRoot && a.followsRoot)
      .sort(compareBySharedAndActivity);
    const followingOnly = accounts
      .filter((a) => a.followedByRoot && !a.followsRoot)
      .sort(compareBySharedAndActivity);
    const followerOnly = accounts
      .filter((a) => !a.followedByRoot)
      .sort(compareBySharedAndActivity);

    const mutualChunks = chunkMembers(mutuals, dynamicClusterSize(mutuals.length, targetSize, 'mutual'));
    const followingChunks = chunkMembers(followingOnly, dynamicClusterSize(followingOnly.length, targetSize, 'following'));
    const followerChunks = chunkMembers(followerOnly, dynamicClusterSize(followerOnly.length, targetSize, 'follower'));
    const totalCreatedPlan = mutualChunks.length + followingChunks.length + followerChunks.length;
    const createdClusters = [];

    const addGroup = (chunks, kind, prefix) => {
      chunks.forEach((members, idx) => {
        this.clusterSeq += 1;
        const clusterId = `cluster:${parentNode.did}:${kind}:${this.clusterSeq}`;
        const label = rankedClusterLabel(members, prefix, idx, chunks.length);

        const spawnOpts = anchorCluster
          ? { parentId: parentNode.did, preservePosition: true }
          : { parentId: parentNode.did, spawnIndex: idx, spawnTotal: chunks.length };

        const offsetAngle = (createdClusters.length / Math.max(1, totalCreatedPlan)) * Math.PI * 2;
        const pos = anchorCluster
          ? {
            x: anchorCluster.x + Math.cos(offsetAngle) * 75,
            y: anchorCluster.y + Math.sin(offsetAngle) * 75,
          }
          : {};

        const { node: cluster } = this.physics.upsertCluster(
          {
            did: clusterId,
            clusterKind: kind,
            label,
            totalCount: members.length,
            members,
            ...pos,
          },
          spawnOpts,
        );
        this.physics.addEdge(parentNode.did, cluster.did, {
          kind: kind === 'mutual' ? 'mutual' : kind === 'following' ? 'following' : 'follower',
        });
        createdClusters.push(cluster);
      });
    };

    addGroup(mutualChunks, 'mutual', 'Mutuals');
    addGroup(followingChunks, 'following', 'Following');
    addGroup(followerChunks, 'follower', 'Followers');

    if (!anchorCluster && (hasUnchartedFollowers || hasUnchartedFollows)) {
      const unchartedSpecs = [];

      if (hasUnchartedFollows) {
        const remFollows = Math.max(
          50,
          (typeof totalFollowsCount === 'number' ? totalFollowsCount : parentNode.loadedFollowsCount + 100) -
            (parentNode.loadedFollowsCount || 0),
        );
        unchartedSpecs.push({
          unchartedKind: 'follows',
          label: 'Deep Following',
          totalCount: remFollows,
        });
      }

      if (hasUnchartedFollowers) {
        const remFollowers = Math.max(
          50,
          (typeof totalFollowersCount === 'number' ? totalFollowersCount : parentNode.loadedFollowerCount + 100) -
            (parentNode.loadedFollowerCount || 0),
        );
        const orbCount = parentNode.isRoot && !hasUnchartedFollows
          ? (remFollowers > 5000 ? 3 : remFollowers > 600 ? 2 : 1)
          : 1;
        const perOrb = Math.ceil(remFollowers / orbCount);
        for (let i = 0; i < orbCount; i += 1) {
          unchartedSpecs.push({
            unchartedKind: 'followers',
            label: orbCount > 1 ? `Deep Followers ${i + 1}` : 'Deep Followers',
            totalCount: i === orbCount - 1 ? Math.max(1, remFollowers - perOrb * (orbCount - 1)) : perOrb,
          });
        }
      }

      unchartedSpecs.forEach((spec, idx) => {
        this.clusterSeq += 1;
        const clusterId = `cluster:${parentNode.did}:uncharted:${this.clusterSeq}`;
        const { node: deepOrb } = this.physics.upsertCluster(
          {
            did: clusterId,
            clusterKind: 'uncharted',
            unchartedKind: spec.unchartedKind,
            label: spec.label,
            totalCount: spec.totalCount,
            members: [],
          },
          {
            parentId: parentNode.did,
            spawnIndex: idx,
            spawnTotal: unchartedSpecs.length,
          },
        );
        this.physics.addEdge(parentNode.did, deepOrb.did, { kind: 'follower' });
        createdClusters.push(deepOrb);
      });
    }

    return createdClusters;
  }

  #handleViewportChange(view) {
    const clusters = this.physics.getClusters();
    if (!clusters.length) return;

    const protectedDids = new Set(this.selectedDid ? [this.selectedDid] : []);

    if (view.zoom < ZOOM_LOD.COLLAPSE_ZOOM && view.targetZoom < ZOOM_LOD.COLLAPSE_ZOOM) {
      let collapsedAny = false;
      for (const cluster of clusters) {
        if (cluster.unpacked) {
          if (this.physics.collapseCluster(cluster.did, { protectedDids })) {
            collapsedAny = true;
          }
        }
      }
      if (collapsedAny) {
        this.#pruneActivityQueueToMaterialized();
        this.#refreshHud();
        this.renderer.requestFrame();
      }
      return;
    }

    if (view.zoom >= ZOOM_LOD.UNPACK_ZOOM && view.targetZoom >= ZOOM_LOD.UNPACK_ZOOM) {
      const viewW = view.maxX - view.minX;
      const viewH = view.maxY - view.minY;
      const focusHalfW = viewW * 0.34;
      const focusHalfH = viewH * 0.36;

      const focusCollapsed = clusters
        .filter(
          (c) =>
            !c.unpacked &&
            Math.abs(c.x - view.x) <= focusHalfW + c.radius &&
            Math.abs(c.y - view.y) <= focusHalfH + c.radius,
        )
        .sort((a, b) => Math.hypot(a.x - view.x, a.y - view.y) - Math.hypot(b.x - view.x, b.y - view.y));

      const offMarginX = viewW * 0.3;
      const offMarginY = viewH * 0.3;
      let collapsedOffscreen = false;
      for (const c of clusters) {
        if (!c.unpacked) continue;
        const offscreen =
          c.x + c.unpackRadius < view.minX - offMarginX ||
          c.x - c.unpackRadius > view.maxX + offMarginX ||
          c.y + c.unpackRadius < view.minY - offMarginY ||
          c.y - c.unpackRadius > view.maxY + offMarginY;
        if (offscreen && this.physics.collapseCluster(c.did, { protectedDids })) {
          collapsedOffscreen = true;
        }
      }
      if (collapsedOffscreen) {
        this.#pruneActivityQueueToMaterialized();
        this.#refreshHud();
      }

      if (focusCollapsed.length > 0) {
        let materializedCount = this.physics.nodes.filter((n) => !n.isCluster).length;
        const maxUnpackPerPass = view.zoom >= 1.55 ? 3 : 2;
        let unpackedThisPass = 0;

        for (const cluster of focusCollapsed) {
          if (unpackedThisPass >= maxUnpackPerPass) break;
          if (materializedCount >= GRAPH_LIMITS.MAX_MATERIALIZED_NODES) break;

          if (cluster.clusterKind === 'uncharted') {
            if (!cluster.loading && navigator.onLine) {
              this.#streamUnchartedCluster(cluster);
              unpackedThisPass += 1;
            }
            break;
          }

          const spawned = this.#unpackAndLoadCluster(cluster);
          materializedCount += spawned.length;
          unpackedThisPass += 1;
        }
      }
    }
  }

  /**
   * Re-bins collapsed clusters of a ring when streaming extra Deep Nebula pages pushes
   * orb count past MAX_ORBS_PER_RING, preventing multi-row ring crowding or interleaving.
   */
  #compactRingClusters(parentNode, kind, prefix) {
    const maxOrbs = GRAPH_LIMITS.MAX_ORBS_PER_RING[kind] || 14;
    const allOfKind = this.physics.nodes.filter(
      (n) => n.isCluster && n.parentId === parentNode.did && n.clusterKind === kind,
    );
    if (allOfKind.length <= maxOrbs) return;

    const unpacked = allOfKind.filter((c) => c.unpacked);
    const collapsed = allOfKind.filter((c) => !c.unpacked);
    const targetCollapsedOrbs = Math.max(2, maxOrbs - unpacked.length);
    if (collapsed.length <= targetCollapsedOrbs) return;

    const pooled = [];
    for (const c of collapsed) {
      for (const m of c.members) {
        pooled.push({
          ...m,
          sharedConnections: Math.max(m.sharedConnections || 0, this.physics.getSharedCount(m.did)),
        });
      }
      this.physics.removeNode(c.did);
    }
    pooled.sort(compareBySharedAndActivity);

    const chunkSize = Math.max(getNetworkProfile().targetClusterSize, Math.ceil(pooled.length / targetCollapsedOrbs));
    const newChunks = chunkMembers(pooled, chunkSize);

    newChunks.forEach((members, idx) => {
      this.clusterSeq += 1;
      const clusterId = `cluster:${parentNode.did}:${kind}:${this.clusterSeq}`;
      const label = rankedClusterLabel(members, prefix, idx, newChunks.length + unpacked.length);
      const { node: cluster } = this.physics.upsertCluster(
        {
          did: clusterId,
          clusterKind: kind,
          label,
          totalCount: members.length,
          members,
        },
        {
          parentId: parentNode.did,
          spawnIndex: idx,
          spawnTotal: newChunks.length,
        },
      );
      this.physics.addEdge(parentNode.did, cluster.did, {
        kind: kind === 'mutual' ? 'mutual' : kind === 'following' ? 'following' : 'follower',
      });
    });
  }

  #unpackAndLoadCluster(cluster, { ensureDid = null } = {}) {
    const spawned = this.physics.unpackCluster(cluster.did, { ensureDid });
    if (!spawned.length) return spawned;

    if (navigator.onLine) {
      for (const node of spawned) {
        if (node.status === 'unknown') {
          const priority = 20 + Math.min(40, (node.sharedConnections || 0) * 4);
          this.activityScheduler.enqueue(node.did, priority);
        }
      }
    }

    this.#refreshHud();
    this.renderer.requestFrame();
    this.#scheduleSave(600);
    return spawned;
  }

  async handleSelectCluster(cluster) {
    if (!cluster || !cluster.isCluster) return;

    this.renderer.zoomToCluster(cluster, { panelOpen: this.ui.isPanelOpen() });

    if (cluster.clusterKind === 'uncharted') {
      await this.#streamUnchartedCluster(cluster);
      return;
    }

    if (!cluster.unpacked) {
      const spawned = this.#unpackAndLoadCluster(cluster);
      announcePolite(`Unpacked ${cluster.label} showing ${spawned.length || cluster.totalCount} individual accounts.`);
    }
  }

  async #streamUnchartedCluster(cluster) {
    if (!cluster || cluster.loading || this.streamingClusters.has(cluster.did)) return;

    const parentNode = this.physics.getNode(cluster.parentId);
    const rootNode = this.getRootNode();
    const isFollowsStream = cluster.unchartedKind === 'follows';
    const currentCursor = isFollowsStream ? parentNode?.followsCursor : parentNode?.followersCursor;

    if (!parentNode || !rootNode || !currentCursor) {
      this.physics.removeNode(cluster.did);
      this.#refreshHud();
      this.renderer.requestFrame();
      return;
    }

    if (!navigator.onLine) {
      this.ui.showFeedback('Offline — reconnect to stream additional uncharted accounts.');
      return;
    }

    this.streamingClusters.add(cluster.did);
    cluster.loading = true;
    this.renderer.requestFrame();
    this.ui.showProgress(
      isFollowsStream
        ? `Charting more accounts @${parentNode.handle} follows…`
        : `Charting deeper followers of @${parentNode.handle}…`,
    );

    try {
      const net = getNetworkProfile();
      const page = isFollowsStream
        ? await fetchFollowsPaginated(parentNode.did, {
          maxCount: net.extendBatchFollowers,
          startCursor: currentCursor,
        })
        : await fetchFollowersPaginated(parentNode.did, {
          maxCount: net.extendBatchFollowers,
          startCursor: currentCursor,
        });

      const batchList = isFollowsStream ? page.follows : page.followers;
      const existingLoadedDids = new Set(this.physics.getAllLoadedAccounts().map((a) => a.did));
      const fresh = batchList.filter((f) => f.did !== rootNode.did && !existingLoadedDids.has(f.did));

      if (isFollowsStream) {
        parentNode.followsCursor = page.cursor;
        parentNode.loadedFollowsCount = (parentNode.loadedFollowsCount || 0) + fresh.length;
      } else {
        parentNode.followersCursor = page.cursor;
        parentNode.loadedFollowerCount = (parentNode.loadedFollowerCount || 0) + fresh.length;
      }

      let prepared = [];
      if (isFollowsStream) {
        prepared = fresh.map((f) => ({
          ...f,
          followedByRoot: parentNode.isRoot,
          followsRoot: false,
          sharedConnections: this.physics.getSharedCount(f.did),
          status: 'unknown',
        }));
      } else {
        let followingSet = new Set();
        if (fresh.length) {
          try {
            followingSet = await fetchRootFollowingSet(
              rootNode.did,
              fresh.map((f) => f.did),
            );
          } catch {
            // Non-fatal
          }
        }
        prepared = fresh.map((f) => ({
          ...f,
          followsRoot: parentNode.isRoot,
          followedByRoot: followingSet.has(f.did),
          sharedConnections: this.physics.getSharedCount(f.did),
          status: 'unknown',
        }));
      }

      this.#indexAccounts(prepared);

      if (prepared.length) {
        const newClusters = this.#populateAccountClusters(parentNode, prepared, {
          targetSize: net.targetClusterSize,
          anchorCluster: cluster,
        });

        if (newClusters.length > 0) {
          this.#unpackAndLoadCluster(newClusters[0]);
          this.renderer.zoomToCluster(newClusters[0], { panelOpen: this.ui.isPanelOpen() });
        }

        // Keep ring orb counts strictly within MAX_ORBS_PER_RING so bands never interleave
        if (isFollowsStream) {
          this.#compactRingClusters(parentNode, 'following', 'Following');
        } else {
          this.#compactRingClusters(parentNode, 'follower', 'Followers');
          this.#compactRingClusters(parentNode, 'mutual', 'Mutuals');
        }
      }

      if (!page.cursor) {
        const matchingUncharted = this.physics.nodes.filter(
          (n) =>
            n.isCluster &&
            n.clusterKind === 'uncharted' &&
            n.parentId === parentNode.did &&
            n.unchartedKind === cluster.unchartedKind,
        );
        for (const u of matchingUncharted) {
          this.physics.removeNode(u.did);
        }
      } else {
        const nextCount = Math.max(25, cluster.totalCount - fresh.length);
        cluster.totalCount = nextCount;
        cluster.radius = this.physics.computeClusterRadius(nextCount);
        cluster.loading = false;
      }

      this.physics.reheat(0.55);
      this.#refreshHud();
      this.renderer.requestFrame();
      this.#scheduleSave(400);
      announcePolite(`Streamed ${fresh.length} more accounts for @${parentNode.handle}.`);
    } catch (err) {
      cluster.loading = false;
      this.ui.showFeedback(err?.message || 'Could not load deeper accounts right now.');
    } finally {
      this.streamingClusters.delete(cluster.did);
      this.ui.hideProgress();
      this.renderer.requestFrame();
    }
  }

  #pruneActivityQueueToMaterialized() {
    const activeDids = new Set();
    for (const node of this.physics.nodes) {
      if (!node.isCluster) activeDids.add(node.did);
    }
    this.activityScheduler.pruneQueue(activeDids);
  }

  async #hydrateSnapshot(snapshot, { fromOfflineFallback = false } = {}) {
    this.activityScheduler.reset();
    this.sharedScanner.reset();
    this.expandingDids.clear();
    this.streamingClusters.clear();
    this.deepProbedDids.clear();
    this.rootNeighborhoodDids.clear();
    this.handleByDid.clear();
    this.physics.clear();
    this.rootDid = snapshot.id;
    this.selectedDid = null;

    const nodes = snapshot.nodes || [];
    for (let i = 0; i < nodes.length; i += 1) {
      this.physics.upsertNode(nodes[i], { preservePosition: true });
      if (i > 0 && i % 50 === 0) {
        await yieldToMain();
      }
    }

    for (const edge of snapshot.edges || []) {
      this.physics.addEdge(edge.source, edge.target, { kind: edge.kind });
    }

    const allAccounts = this.physics.getAllLoadedAccounts();
    this.#indexAccounts(allAccounts);
    this.coreAnchorDids = allAccounts.filter((a) => !a.isRoot).slice(0, 60).map((a) => a.did);

    this.physics.alpha = 0;
    this.ui.setWelcomeVisible(false);
    this.#refreshHud();
    document.title = `@${snapshot.rootHandle} | deepsky`;
    this.renderer.setSelected(null);
    this.renderer.fitToGraph({ panelOpen: false, instant: true });
    this.renderer.requestFrame();

    if (navigator.onLine) {
      this.#queueUncheckedActivity();
    }

    const summary = this.physics.getGraphSummary();
    const modeNote = fromOfflineFallback ? ' (offline cache)' : '';
    announcePolite(`Opened saved constellation for @${snapshot.rootHandle} with ${summary.totalAccounts} accounts${modeNote}.`);
  }

  async #inspectAccountByDid(did) {
    let node = this.physics.getNode(did);
    if (!node) {
      const parentCluster = this.physics.findClusterContaining(did);
      if (parentCluster) {
        this.#unpackAndLoadCluster(parentCluster, { ensureDid: did });
        node = this.physics.getNode(did);
      }
    }
    if (node && !node.isCluster) {
      await this.handleSelectNode(node);
    }
  }

  async handleSelectNode(node) {
    if (!node || node.isCluster) return;
    this.selectedDid = node.did;
    this.renderer.setSelected(node.did);
    this.renderer.focusNode(node, { panelOpen: true });

    this.#refreshSelectedPanel();

    if (this.auth.isSignedIn() && node.did !== this.auth.getSession()?.did) {
      this.#ensureFollowStatusChecked(node.did);
    }

    if (navigator.onLine && node.status === 'unknown') {
      this.activityScheduler.bump(node.did, 200);
    }

    // Run a targeted high-priority probe against up to 60 core connections so shared count is crisp
    if (navigator.onLine && !node.isRoot && !this.deepProbedDids.has(node.did) && this.coreAnchorDids.length) {
      this.deepProbedDids.add(node.did);
      this.sharedScanner.probeActor(node.did, this.coreAnchorDids);
    }

    if (navigator.onLine && node.followersCount === null) {
      fetchProfile(node.did)
        .then((full) => {
          const target = this.physics.getNode(node.did);
          if (!target) return;
          target.followersCount = full.followersCount;
          target.followsCount = full.followsCount;
          target.postsCount = full.postsCount;
          if (full.bio && !target.bio) target.bio = full.bio;
          if (this.selectedDid === target.did) {
            this.#refreshSelectedPanel();
          }
          this.#scheduleSave();
        })
        .catch(() => {
          // Non-fatal
        });
    }

    if (!node.isRoot && !node.expanded) {
      await this.extendNodeFollowers(node.did, { loadMore: false });
    }
  }

  async extendNodeFollowers(did, { loadMore = false } = {}) {
    const hub = this.physics.getNode(did);
    const rootNode = this.getRootNode();
    if (!hub || hub.isCluster || !rootNode || this.expandingDids.has(did)) return;

    if (!navigator.onLine) {
      if (this.selectedDid === did) {
        this.#refreshSelectedPanel({
          offlineNote: 'Offline in deep space — reconnect to chart new follower moons.',
        });
      }
      return;
    }

    if (hub.expanded && !hub.followersCursor && loadMore) return;

    this.expandingDids.add(did);
    if (this.selectedDid === did) {
      this.#refreshSelectedPanel();
    }
    this.ui.showProgress(`Charting followers of @${hub.handle}…`);

    try {
      const net = getNetworkProfile();
      const page = await fetchFollowersPaginated(hub.did, {
        maxCount: net.extendBatchFollowers,
        startCursor: hub.expanded ? hub.followersCursor : null,
      });

      const fetched = page.followers;

      // Zero-cost shared-connection harvest: any follower of `hub` already in root's galaxy is a shared connection!
      for (const f of fetched) {
        if (f.handle) this.handleByDid.set(f.did, f.handle);
        if (f.did !== rootNode.did && this.rootNeighborhoodDids.has(f.did)) {
          this.physics.recordSharedPair(hub.did, f.did);
        }
      }

      let rootFollowsExtended = new Set();
      try {
        rootFollowsExtended = await fetchRootFollowingSet(
          rootNode.did,
          fetched.map((f) => f.did),
        );
      } catch {
        // Non-fatal
      }

      const prevLoaded = hub.loadedFollowerCount || 0;
      this.physics.markExpanded(hub.did, {
        cursor: page.cursor,
        loadedCount: prevLoaded + fetched.length,
      });

      const prepared = fetched
        .map((f) => ({
          ...f,
          followedByRoot: rootFollowsExtended.has(f.did),
          followsRoot: false,
          sharedConnections: this.physics.getSharedCount(f.did),
          status: 'unknown',
        }))
        .sort(compareBySharedAndActivity);

      const shouldClusterSub = prepared.length > net.clusterThreshold || Boolean(page.cursor);

      if (shouldClusterSub) {
        const existingUncharted = this.physics.nodes.find(
          (n) =>
            n.isCluster &&
            n.clusterKind === 'uncharted' &&
            n.parentId === hub.did &&
            n.unchartedKind === 'followers',
        );
        this.#populateAccountClusters(hub, prepared, {
          targetSize: net.targetClusterSize,
          totalFollowersCount: hub.followersCount,
          hasUnchartedFollowers: Boolean(page.cursor) && !existingUncharted,
          hasUnchartedFollows: false,
          anchorCluster: existingUncharted || null,
        });
        if (existingUncharted) {
          if (!page.cursor) {
            this.physics.removeNode(existingUncharted.did);
          } else {
            existingUncharted.totalCount = Math.max(25, existingUncharted.totalCount - prepared.length);
            existingUncharted.radius = this.physics.computeClusterRadius(existingUncharted.totalCount);
          }
        }
      } else {
        prepared.forEach((f, idx) => {
          const { node: child, created } = this.physics.upsertNode(f, {
            parentId: hub.did,
            spawnIndex: idx,
            spawnTotal: prepared.length,
          });

          this.physics.addEdge(hub.did, child.did, { kind: 'follower' });
          if (f.followedByRoot && child.did !== rootNode.did) {
            this.physics.addEdge(rootNode.did, child.did, { kind: 'following' });
          }

          if (created) {
            this.activityScheduler.enqueue(child.did, 15 + Math.min(40, (f.sharedConnections || 0) * 4));
          }
        });
      }

      if (this.physics.reducedMotion) {
        this.physics.preSettle(35);
      } else {
        this.physics.reheat(0.68);
      }

      this.#refreshHud();
      this.renderer.focusNode(hub, { panelOpen: this.ui.isPanelOpen() });
      this.renderer.requestFrame();
      this.#scheduleSave(300);

      announcePolite(
        shouldClusterSub
          ? `Charted ${prepared.length} followers of @${hub.handle} into nebula clusters.`
          : `Extended constellation with ${prepared.length} followers of @${hub.handle}.`,
      );
    } catch (err) {
      if (this.selectedDid === did) {
        this.#refreshSelectedPanel({
          offlineNote: err?.message || 'Could not load followers right now.',
        });
      }
    } finally {
      this.expandingDids.delete(did);
      this.ui.hideProgress();
      if (this.selectedDid === did) {
        this.#refreshSelectedPanel();
      }
    }
  }

  #handleActivityResult(did, result) {
    const node = this.physics.getNode(did);
    if (!node || node.isCluster || !result) return;

    node.status = result.status;
    node.activityAt = result.activityAt;
    node.lastPost = result.lastPost;

    this.renderer.requestFrame();

    if (this.selectedDid === did) {
      this.#refreshSelectedPanel();
    }

    this.#scheduleRerank(900);
    this.#scheduleSave(900);
  }

  #queueUncheckedActivity() {
    for (const node of this.physics.nodes) {
      if (!node.isCluster && node.status === 'unknown') {
        const priority = node.isRoot ? 100 : 15 + Math.min(40, (node.sharedConnections || 0) * 4);
        this.activityScheduler.enqueue(node.did, priority);
      }
    }
  }

  #scheduleSave(delayMs = 700) {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(async () => {
      const snap = this.physics.exportSnapshot();
      if (!snap) return;
      await saveGraphSnapshot(snap);
      await this.refreshSavedList();
    }, delayMs);
  }

  async #openDirectory(filter = { query: '', relation: 'all' }) {
    const normalized = typeof filter === 'string' ? { query: filter, relation: 'all' } : filter;
    this.lastDirectoryFilter = normalized;
    await this.ui.renderDirectoryTable(this.physics.getAllLoadedAccounts(), this.getRootNode(), normalized);
  }
}

new DeepSkyApp();
