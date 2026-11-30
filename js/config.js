export const API_BASE = 'https://public.api.bsky.app/xrpc';

export const ACTIVITY_DAYS = {
  ACTIVE: 7,
  RECENT: 30,
};

export const STORAGE_CONFIG = {
  DB_NAME: 'deepsky-offline-v1',
  DB_VERSION: 1,
  STORE_GRAPHS: 'graphs',
  MAX_SAVED_GRAPHS: 20,
};

export const GRAPH_LIMITS = {
  MAX_MATERIALIZED_NODES: 240,
  MAX_UNPACK_PER_CLUSTER: 26,
  RELATIONSHIP_BATCH: 30,
  PAGE_SIZE: 100,
  DIRECTORY_INITIAL_ROWS: 80,
  DIRECTORY_PAGE_ROWS: 100,
  MAX_ORBS_PER_RING: {
    mutual: 10,
    following: 14,
    follower: 16,
  },
};

export const ZOOM_LOD = {
  UNPACK_ZOOM: 1.05,
  COLLAPSE_ZOOM: 0.78,
  CLUSTER_FOCUS_ZOOM: 1.28,
};

/**
 * Adapts batch sizes, clustering thresholds, and scan budgets to the user's connection
 * so mid-tier mobile devices and slow 3G connections stay snappy and low-bandwidth.
 */
export function getNetworkProfile() {
  const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  const saveData = Boolean(conn?.saveData);
  const type = conn?.effectiveType || '4g';
  const isSlow = saveData || type === 'slow-2g' || type === '2g' || type === '3g';

  if (isSlow) {
    return {
      isSlow: true,
      clusterThreshold: 24,
      targetClusterSize: 22,
      maxUpfrontFollowers: 300,
      maxUpfrontFollows: 300,
      extendBatchFollowers: 60,
      mutualCheckCap: 90,
      sharedProbeAnchors: 6,
      sharedMaxTargets: 90,
      sharedConcurrency: 3,
      activityConcurrency: 2,
      avatarConcurrency: 3,
      requestTimeoutMs: 18000,
    };
  }

  return {
    isSlow: false,
    clusterThreshold: 32,
    targetClusterSize: 24,
    maxUpfrontFollowers: 600,
    maxUpfrontFollows: 600,
    extendBatchFollowers: 100,
    mutualCheckCap: 180,
    sharedProbeAnchors: 10,
    sharedMaxTargets: 180,
    sharedConcurrency: 6,
    activityConcurrency: 4,
    avatarConcurrency: 6,
    requestTimeoutMs: 12000,
  };
}
