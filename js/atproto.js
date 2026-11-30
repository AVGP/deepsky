import { API_BASE, GRAPH_LIMITS, getNetworkProfile } from './config.js';
import { atUriToBskyPostUrl, classifyActivity, toThumbnailAvatar } from './utils.js';

const inFlight = new Map();

export class AtprotoError extends Error {
  constructor(message, { status = 0, code = 'UNKNOWN', offline = false } = {}) {
    super(message);
    this.name = 'AtprotoError';
    this.status = status;
    this.code = code;
    this.offline = offline;
  }
}

async function fetchJson(path, params = {}, { signal, retries = 1 } = {}) {
  const url = new URL(`${API_BASE}/${path}`);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        url.searchParams.append(key, String(item));
      }
    } else {
      url.searchParams.set(key, String(value));
    }
  }

  const cacheKey = url.toString();
  if (!signal && inFlight.has(cacheKey)) {
    return inFlight.get(cacheKey);
  }

  const run = async () => {
    const { requestTimeoutMs } = getNetworkProfile();

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), requestTimeoutMs);

      const onParentAbort = () => controller.abort();
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timeoutId);
          throw new DOMException('Aborted', 'AbortError');
        }
        signal.addEventListener('abort', onParentAbort, { once: true });
      }

      try {
        const response = await fetch(cacheKey, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });

        clearTimeout(timeoutId);
        if (signal) signal.removeEventListener('abort', onParentAbort);

        if (response.ok) {
          return await response.json();
        }

        let errBody = null;
        try {
          errBody = await response.json();
        } catch {
          // Non-JSON error body
        }

        if ((response.status === 429 || response.status >= 500) && attempt < retries) {
          const delay = 450 * (2 ** attempt);
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }

        if (response.status === 400 || response.status === 404) {
          throw new AtprotoError(
            errBody?.message || 'Account not found on Bluesky. Double-check the handle!',
            { status: response.status, code: errBody?.error || 'NOT_FOUND' },
          );
        }

        throw new AtprotoError(
          errBody?.message || `Bluesky API returned status ${response.status}`,
          { status: response.status, code: errBody?.error || 'HTTP_ERROR' },
        );
      } catch (err) {
        clearTimeout(timeoutId);
        if (signal) signal.removeEventListener('abort', onParentAbort);

        if (err instanceof AtprotoError) throw err;
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

        if (attempt < retries && navigator.onLine) {
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
          continue;
        }

        const isOffline = !navigator.onLine;
        throw new AtprotoError(
          isOffline
            ? 'You are currently offline. Load a saved constellation to browse offline!'
            : 'Network timed out reaching Bluesky. Please retry.',
          { offline: isOffline, code: isOffline ? 'OFFLINE' : 'NETWORK_ERROR' },
        );
      }
    }

    throw new AtprotoError('Request failed');
  };

  const promise = run().finally(() => {
    inFlight.delete(cacheKey);
  });

  if (!signal) {
    inFlight.set(cacheKey, promise);
  }
  return promise;
}

export function normalizeActorRecord(actor) {
  return {
    did: actor.did,
    handle: actor.handle,
    displayName: actor.displayName || actor.handle,
    avatar: toThumbnailAvatar(actor.avatar || ''),
    avatarFull: actor.avatar || '',
    bio: actor.description || '',
    followersCount: typeof actor.followersCount === 'number' ? actor.followersCount : null,
    followsCount: typeof actor.followsCount === 'number' ? actor.followsCount : null,
    postsCount: typeof actor.postsCount === 'number' ? actor.postsCount : null,
  };
}

export async function fetchProfile(actor, { signal } = {}) {
  const data = await fetchJson('app.bsky.actor.getProfile', { actor }, { signal });
  return normalizeActorRecord(data);
}

export async function fetchFollowers(actor, { limit = 100, cursor, signal } = {}) {
  const data = await fetchJson(
    'app.bsky.graph.getFollowers',
    { actor, limit, cursor },
    { signal },
  );
  return {
    subject: data.subject ? normalizeActorRecord(data.subject) : null,
    followers: Array.isArray(data.followers) ? data.followers.map(normalizeActorRecord) : [],
    cursor: data.cursor || null,
  };
}

/**
 * Paginates through an account's followers up to `maxCount` (at 100 per lightweight page),
 * deduplicating by DID and reporting incremental progress via `onPage`.
 */
export async function fetchFollowersPaginated(
  actor,
  { maxCount = 600, startCursor = null, onPage = null, signal } = {},
) {
  const all = [];
  const seen = new Set();
  let cursor = startCursor;
  let subject = null;
  let pages = 0;

  while (all.length < maxCount) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const remaining = maxCount - all.length;
    const limit = Math.min(GRAPH_LIMITS.PAGE_SIZE, Math.max(20, remaining));
    const page = await fetchFollowers(actor, { limit, cursor, signal });

    if (!subject && page.subject) subject = page.subject;

    let addedThisPage = 0;
    for (const f of page.followers) {
      if (!seen.has(f.did)) {
        seen.add(f.did);
        all.push(f);
        addedThisPage += 1;
      }
    }

    pages += 1;
    cursor = page.cursor;
    onPage?.({ loaded: all.length, pages, hasMore: Boolean(cursor) });

    if (!cursor || addedThisPage === 0) break;
  }

  return {
    subject,
    followers: all,
    cursor,
  };
}

export async function fetchFollows(actor, { limit = 100, cursor, signal } = {}) {
  const data = await fetchJson(
    'app.bsky.graph.getFollows',
    { actor, limit, cursor },
    { signal },
  );
  return {
    subject: data.subject ? normalizeActorRecord(data.subject) : null,
    follows: Array.isArray(data.follows) ? data.follows.map(normalizeActorRecord) : [],
    cursor: data.cursor || null,
  };
}

/**
 * Paginates through accounts an actor follows up to `maxCount` (100 per lightweight page),
 * deduplicating by DID and reporting incremental progress via `onPage`.
 */
export async function fetchFollowsPaginated(
  actor,
  { maxCount = 600, startCursor = null, onPage = null, signal } = {},
) {
  const all = [];
  const seen = new Set();
  let cursor = startCursor;
  let subject = null;
  let pages = 0;

  while (all.length < maxCount) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const remaining = maxCount - all.length;
    const limit = Math.min(GRAPH_LIMITS.PAGE_SIZE, Math.max(20, remaining));
    const page = await fetchFollows(actor, { limit, cursor, signal });

    if (!subject && page.subject) subject = page.subject;

    let addedThisPage = 0;
    for (const f of page.follows) {
      if (!seen.has(f.did)) {
        seen.add(f.did);
        all.push(f);
        addedThisPage += 1;
      }
    }

    pages += 1;
    cursor = page.cursor;
    onPage?.({ loaded: all.length, pages, hasMore: Boolean(cursor) });

    if (!cursor || addedThisPage === 0) break;
  }

  return {
    subject,
    follows: all,
    cursor,
  };
}

/**
 * Checks BOTH directions (following and followedBy) between `rootDid` and `otherDids`
 * in batched 30-DID calls, enabling exact Mutual detection even on 35M-follower accounts.
 */
export async function fetchRootRelationshipSets(rootDid, otherDids, { signal } = {}) {
  const following = new Set();
  const followedBy = new Set();
  const unique = [...new Set(otherDids.filter((did) => did && did !== rootDid))];
  if (!unique.length) return { following, followedBy };

  const chunks = [];
  for (let i = 0; i < unique.length; i += GRAPH_LIMITS.RELATIONSHIP_BATCH) {
    chunks.push(unique.slice(i, i + GRAPH_LIMITS.RELATIONSHIP_BATCH));
  }

  const results = await Promise.allSettled(
    chunks.map((others) =>
      fetchJson('app.bsky.graph.getRelationships', { actor: rootDid, others }, { signal }),
    ),
  );

  for (const res of results) {
    if (res.status !== 'fulfilled') continue;
    const rels = res.value?.relationships || [];
    for (const rel of rels) {
      if (!rel?.did) continue;
      if (rel.following) following.add(rel.did);
      if (rel.followedBy) followedBy.add(rel.did);
    }
  }

  return { following, followedBy };
}

/**
 * Checks which DIDs in `otherDids` the root account ALSO follows,
 * using batched app.bsky.graph.getRelationships (30 DIDs per lightweight call).
 */
export async function fetchRootFollowingSet(rootDid, otherDids, { signal } = {}) {
  const { following } = await fetchRootRelationshipSets(rootDid, otherDids, { signal });
  return following;
}

/**
 * Fetches raw relationship records (both following and followedBy) between `actorDid`
 * and a chunk of up to 30 `otherDids` (~620 bytes gzipped per call).
 */
export async function fetchRelationshipsChunk(actorDid, otherDids, { signal } = {}) {
  const unique = [...new Set(otherDids.filter((d) => d && d !== actorDid))].slice(
    0,
    GRAPH_LIMITS.RELATIONSHIP_BATCH,
  );
  if (!unique.length) return [];
  const data = await fetchJson(
    'app.bsky.graph.getRelationships',
    { actor: actorDid, others: unique },
    { signal, retries: 1 },
  );
  return Array.isArray(data.relationships) ? data.relationships : [];
}

/**
 * Background bounded-concurrency scanner that measures shared connections between
 * accounts in the constellation and the root handle's core neighborhood using tiny
 * symmetric getRelationships batches (~620 bytes per 30 pairs).
 */
export class SharedConnectionScanner {
  constructor({ onPairHits, onProgress, onDone } = {}) {
    this.onPairHits = onPairHits;
    this.onProgress = onProgress;
    this.onDone = onDone;
    this.controller = new AbortController();
    this.tasks = [];
    this.totalTasks = 0;
    this.completedTasks = 0;
    this.activeCount = 0;
    this.running = false;
  }

  reset() {
    this.controller.abort();
    this.controller = new AbortController();
    this.tasks.length = 0;
    this.totalTasks = 0;
    this.completedTasks = 0;
    this.activeCount = 0;
    this.running = false;
  }

  /**
   * Queues a matrix of (anchorDid × 30-DID target batches) to measure shared connections
   * across loaded followers without overwhelming slow 3G connections.
   */
  startMatrix(anchorDids, targetDids) {
    this.reset();
    if (!navigator.onLine || !anchorDids.length || !targetDids.length) {
      this.onDone?.();
      return;
    }

    const batches = [];
    for (let i = 0; i < targetDids.length; i += GRAPH_LIMITS.RELATIONSHIP_BATCH) {
      batches.push(targetDids.slice(i, i + GRAPH_LIMITS.RELATIONSHIP_BATCH));
    }

    // Interleave by batch so every follower gets incremental shared counts quickly
    for (let b = 0; b < batches.length; b += 1) {
      for (let a = 0; a < anchorDids.length; a += 1) {
        const anchor = anchorDids[a];
        const others = batches[b].filter((d) => d !== anchor);
        if (others.length) {
          this.tasks.push({ actorDid: anchor, others, priority: 0 });
        }
      }
    }

    this.totalTasks = this.tasks.length;
    this.completedTasks = 0;
    if (!this.totalTasks) {
      this.onDone?.();
      return;
    }

    this.running = true;
    this.#pump();
  }

  /**
   * High-priority targeted probe for a single clicked/inspected account against up to 60 anchors.
   */
  probeActor(actorDid, anchorDids) {
    if (!navigator.onLine || !actorDid || !anchorDids.length) return;
    const filtered = anchorDids.filter((d) => d && d !== actorDid).slice(0, 60);
    for (let i = 0; i < filtered.length; i += GRAPH_LIMITS.RELATIONSHIP_BATCH) {
      const others = filtered.slice(i, i + GRAPH_LIMITS.RELATIONSHIP_BATCH);
      this.tasks.unshift({ actorDid, others, priority: 100 });
      this.totalTasks += 1;
    }
    this.running = true;
    this.#pump();
  }

  #pump() {
    if (!navigator.onLine || this.controller.signal.aborted) return;
    const { sharedConcurrency } = getNetworkProfile();

    while (this.activeCount < sharedConcurrency && this.tasks.length > 0) {
      const task = this.tasks.shift();
      this.#runTask(task);
    }

    if (this.activeCount === 0 && this.tasks.length === 0 && this.running) {
      this.running = false;
      this.onDone?.();
    }
  }

  async #runTask(task) {
    const signal = this.controller.signal;
    this.activeCount += 1;

    try {
      const rels = await fetchRelationshipsChunk(task.actorDid, task.others, { signal });
      if (!signal.aborted && rels.length) {
        const connectedOthers = [];
        for (const rel of rels) {
          if (rel?.did && (rel.following || rel.followedBy)) {
            connectedOthers.push(rel.did);
          }
        }
        if (connectedOthers.length) {
          this.onPairHits?.(task.actorDid, connectedOthers);
        }
      }
    } catch {
      // Non-fatal: continue scanning remaining pairs
    } finally {
      this.activeCount = Math.max(0, this.activeCount - 1);
      this.completedTasks += 1;
      if (!signal.aborted) {
        this.onProgress?.(this.completedTasks, this.totalTasks);
        this.#pump();
      }
    }
  }
}

/**
 * Fetches an account's latest feed items (limit=5) to determine:
 *  - Accurate activity timestamp (active / recently active / inactive)
 *  - Their latest own post (or latest repost if no recent own post) with date & link
 */
export async function fetchLastPost(did, { signal } = {}) {
  const data = await fetchJson(
    'app.bsky.feed.getAuthorFeed',
    { actor: did, limit: 5 },
    { signal, retries: 1 },
  );

  const feed = Array.isArray(data.feed) ? data.feed : [];
  if (!feed.length) {
    return {
      activityAt: null,
      status: 'inactive',
      lastPost: null,
    };
  }

  let latestActivityTs = 0;
  let latestActivityIso = null;
  let latestOwnPost = null;
  let latestOwnTs = 0;
  let latestAnyItem = null;
  let latestAnyTs = 0;

  for (const item of feed) {
    const post = item?.post;
    if (!post?.uri) continue;

    const reasonType = item.reason?.$type || '';
    const isPin = reasonType === 'app.bsky.feed.defs#reasonPin';
    const isRepost = reasonType === 'app.bsky.feed.defs#reasonRepost' || post.author?.did !== did;

    const postDate = post.record?.createdAt || post.indexedAt || null;
    const activityDate = isRepost ? (item.reason?.indexedAt || postDate) : postDate;
    const activityTs = activityDate ? Date.parse(activityDate) : 0;

    // Pinned posts can be years old, so only count non-pinned items for recency unless nothing else exists
    if (!isPin && activityTs > latestActivityTs) {
      latestActivityTs = activityTs;
      latestActivityIso = activityDate;
    }

    const parsedPost = {
      uri: post.uri,
      url: atUriToBskyPostUrl(post.uri, post.author?.handle || did),
      text: (post.record?.text || '').trim(),
      createdAt: postDate,
      activityAt: activityDate,
      isRepost,
      authorHandle: post.author?.handle || '',
      hasMedia: Boolean(post.embed),
      likeCount: post.likeCount ?? 0,
      repostCount: post.repostCount ?? 0,
      replyCount: post.replyCount ?? 0,
    };

    if (!isRepost && (!isPin || !latestOwnPost)) {
      const ownTs = postDate ? Date.parse(postDate) : 0;
      if (!latestOwnPost || (!isPin && ownTs >= latestOwnTs)) {
        latestOwnPost = parsedPost;
        latestOwnTs = ownTs;
      }
    }

    if (!latestAnyItem || (!isPin && activityTs >= latestAnyTs)) {
      latestAnyItem = parsedPost;
      latestAnyTs = activityTs;
    }
  }

  if (!latestActivityIso && latestAnyItem) {
    latestActivityIso = latestAnyItem.activityAt || latestAnyItem.createdAt;
  }

  const chosenPost = latestOwnPost || latestAnyItem;
  return {
    activityAt: latestActivityIso,
    status: classifyActivity(latestActivityIso),
    lastPost: chosenPost,
  };
}

/**
 * Priority-aware bounded-concurrency scheduler for background activity checks.
 * Keeps slow 3G connections responsive while prioritizing user-clicked nodes immediately.
 */
export class ActivityScheduler {
  constructor(onResult) {
    this.onResult = onResult;
    this.queue = [];
    this.queuedSet = new Set();
    this.activeCount = 0;
    this.activeDids = new Set();
    this.controller = new AbortController();
  }

  reset() {
    this.controller.abort();
    this.controller = new AbortController();
    this.queue.length = 0;
    this.queuedSet.clear();
    this.activeDids.clear();
    this.activeCount = 0;
  }

  enqueue(did, priority = 0) {
    if (!did || this.activeDids.has(did)) return;
    if (this.queuedSet.has(did)) {
      if (priority > 0) this.bump(did, priority);
      return;
    }
    this.queuedSet.add(did);
    this.queue.push({ did, priority });
    this.queue.sort((a, b) => b.priority - a.priority);
    this.#pump();
  }

  bump(did, priority = 100) {
    const entry = this.queue.find((item) => item.did === did);
    if (entry) {
      entry.priority = Math.max(entry.priority, priority);
      this.queue.sort((a, b) => b.priority - a.priority);
    } else if (!this.activeDids.has(did)) {
      this.enqueue(did, priority);
    }
  }

  /**
   * Drops queued (not yet started) activity checks for nodes no longer unpacked,
   * saving bandwidth on slow 3G when users zoom back out to galaxy overview.
   */
  pruneQueue(keepDidSet) {
    this.queue = this.queue.filter((item) => {
      const keep = keepDidSet.has(item.did);
      if (!keep) this.queuedSet.delete(item.did);
      return keep;
    });
  }

  #pump() {
    if (!navigator.onLine) return;
    const { activityConcurrency } = getNetworkProfile();
    while (this.activeCount < activityConcurrency && this.queue.length > 0) {
      const next = this.queue.shift();
      this.queuedSet.delete(next.did);
      this.#runOne(next.did);
    }
  }

  async #runOne(did) {
    const signal = this.controller.signal;
    this.activeCount += 1;
    this.activeDids.add(did);

    try {
      const result = await fetchLastPost(did, { signal });
      if (!signal.aborted) {
        this.onResult(did, result, null);
      }
    } catch (err) {
      if (!signal.aborted && err?.name !== 'AbortError') {
        this.onResult(did, null, err);
      }
    } finally {
      this.activeDids.delete(did);
      this.activeCount = Math.max(0, this.activeCount - 1);
      if (!signal.aborted) {
        this.#pump();
      }
    }
  }
}
