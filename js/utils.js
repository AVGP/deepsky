import { ACTIVITY_DAYS } from './config.js';

export const STATUS_META = {
  active: {
    key: 'active',
    label: 'Active',
    detail: 'Posted within 7 days',
    symbol: '✦',
    color: '#5effb0',
    ringColor: 'rgba(94, 255, 176, 0.9)',
  },
  recent: {
    key: 'recent',
    label: 'Recently active',
    detail: 'Active 8–30 days ago',
    symbol: '◐',
    color: '#ffbe55',
    ringColor: 'rgba(255, 190, 85, 0.9)',
  },
  inactive: {
    key: 'inactive',
    label: 'Inactive',
    detail: 'No posts in over 30 days',
    symbol: '☾',
    color: '#9aa3c7',
    ringColor: 'rgba(154, 163, 199, 0.85)',
  },
  unknown: {
    key: 'unknown',
    label: 'Scanning',
    detail: 'Checking recent activity',
    symbol: '·',
    color: '#56f0ff',
    ringColor: 'rgba(86, 240, 255, 0.65)',
  },
};

/**
 * Yields to the main thread using scheduler.yield() where available,
 * falling back to setTimeout(0) so interactions stay responsive (good INP).
 */
export async function yieldToMain() {
  if ('scheduler' in window && typeof window.scheduler.yield === 'function') {
    return window.scheduler.yield();
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function normalizeHandle(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/^@+/, '');
  if (!trimmed) return '';
  if (trimmed.startsWith('did:')) return trimmed;
  return trimmed.toLowerCase();
}

export function isValidHandleOrDid(value) {
  if (!value) return false;
  if (value.startsWith('did:')) {
    return /^did:[a-z]+:[a-zA-Z0-9._:%-]+$/.test(value);
  }
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(value);
}

/**
 * Switches Bluesky full-size avatar URLs (~58 KB) to compact WebP thumbnails (~1.8 KB)
 * for dramatic speedups on slow 3G connections.
 */
export function toThumbnailAvatar(url) {
  if (!url || typeof url !== 'string') return '';
  if (url.startsWith('https://cdn.bsky.app/img/avatar/plain/')) {
    return url.replace('/img/avatar/plain/', '/img/avatar_thumbnail/plain/');
  }
  return url;
}

export function atUriToBskyPostUrl(uri, authorHandleOrDid) {
  if (!uri || typeof uri !== 'string') return '';
  const match = /^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/.exec(uri);
  if (!match) return '';
  const [, did, rkey] = match;
  const actor = authorHandleOrDid || did;
  return `https://bsky.app/profile/${encodeURIComponent(actor)}/post/${encodeURIComponent(rkey)}`;
}

export function bskyProfileUrl(handleOrDid, fallbackDid = '') {
  const actor = handleOrDid && handleOrDid !== 'handle.invalid'
    ? handleOrDid
    : (fallbackDid || handleOrDid || '');
  return `https://bsky.app/profile/${encodeURIComponent(actor)}`;
}

export const ACTIVITY_RANK = {
  active: 3,
  recent: 2,
  unknown: 1,
  inactive: 0,
};

/**
 * Canonical account ordering:
 *  1. Origin star first (when present)
 *  2. Shared connections count (descending)
 *  3. Activity tier (Active > Recently active > Scanning > Inactive)
 *  4. Latest activity timestamp (descending)
 *  5. Connection strength (Mutual > Following > Follower), then alphabetical handle
 */
export function compareBySharedAndActivity(a, b) {
  if (Boolean(a.isRoot) !== Boolean(b.isRoot)) {
    return a.isRoot ? -1 : 1;
  }

  const sharedA = typeof a.sharedConnections === 'number' ? a.sharedConnections : 0;
  const sharedB = typeof b.sharedConnections === 'number' ? b.sharedConnections : 0;
  if (sharedB !== sharedA) return sharedB - sharedA;

  const actA = ACTIVITY_RANK[a.status || 'unknown'] ?? 1;
  const actB = ACTIVITY_RANK[b.status || 'unknown'] ?? 1;
  if (actB !== actA) return actB - actA;

  const tsA = a.activityAt ? Date.parse(a.activityAt) || 0 : 0;
  const tsB = b.activityAt ? Date.parse(b.activityAt) || 0 : 0;
  if (tsB !== tsA) return tsB - tsA;

  const relScore = (n) => (n.followedByRoot && n.followsRoot ? 2 : n.followedByRoot ? 1 : 0);
  const relDiff = relScore(b) - relScore(a);
  if (relDiff !== 0) return relDiff;

  return (a.handle || a.did || '').localeCompare(b.handle || b.did || '', undefined, {
    sensitivity: 'base',
  });
}

export function classifyActivity(isoDate) {
  if (isoDate === undefined) return 'unknown';
  if (isoDate === null || isoDate === '') return 'inactive';
  const time = Date.parse(isoDate);
  if (Number.isNaN(time)) return 'inactive';
  const ageDays = (Date.now() - time) / (1000 * 60 * 60 * 24);
  if (ageDays <= ACTIVITY_DAYS.ACTIVE) return 'active';
  if (ageDays <= ACTIVITY_DAYS.RECENT) return 'recent';
  return 'inactive';
}

const rtf = typeof Intl !== 'undefined' && Intl.RelativeTimeFormat
  ? new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' })
  : null;

const dtf = typeof Intl !== 'undefined' && Intl.DateTimeFormat
  ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  : null;

const dtfShort = typeof Intl !== 'undefined' && Intl.DateTimeFormat
  ? new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
  : null;

const compactNum = typeof Intl !== 'undefined' && Intl.NumberFormat
  ? new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })
  : null;

export function formatRelativeDate(isoDate) {
  if (!isoDate) return 'No posts';
  const ts = Date.parse(isoDate);
  if (Number.isNaN(ts)) return 'Unknown date';
  const diffSec = Math.round((ts - Date.now()) / 1000);
  const abs = Math.abs(diffSec);

  if (!rtf) return new Date(ts).toLocaleDateString();
  if (abs < 60) return rtf.format(diffSec, 'second');
  if (abs < 3600) return rtf.format(Math.round(diffSec / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(diffSec / 3600), 'hour');
  if (abs < 86400 * 30) return rtf.format(Math.round(diffSec / 86400), 'day');
  if (abs < 86400 * 365) return rtf.format(Math.round(diffSec / (86400 * 30)), 'month');
  return rtf.format(Math.round(diffSec / (86400 * 365)), 'year');
}

export function formatFullDate(isoDate) {
  if (!isoDate) return '';
  const ts = Date.parse(isoDate);
  if (Number.isNaN(ts)) return '';
  return dtf ? dtf.format(new Date(ts)) : new Date(ts).toLocaleString();
}

export function formatShortDate(isoDate) {
  if (!isoDate) return '—';
  const ts = Date.parse(isoDate);
  if (Number.isNaN(ts)) return '—';
  return dtfShort ? dtfShort.format(new Date(ts)) : new Date(ts).toLocaleDateString();
}

export function formatCompactNumber(value) {
  if (typeof value !== 'number' || Number.isNaN(value)) return '—';
  return compactNum ? compactNum.format(value) : String(value);
}

export function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function getInitials(displayName, handle) {
  const source = (displayName || handle || '?').trim();
  const words = source.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return (words[0][0] + words[1][0]).toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

/**
 * Safely renders plain text with clickable https:// links and @handle links
 * using pure DOM APIs (never innerHTML) to prevent XSS.
 */
export function renderRichText(container, text) {
  container.textContent = '';
  if (!text) return;

  const tokenRegex = /(https?:\/\/[^\s<>()]+)|(@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)/g;
  let lastIndex = 0;
  let match;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      container.append(document.createTextNode(text.slice(lastIndex, match.index)));
    }

    const rawToken = match[0];
    if (match[1]) {
      let cleanUrl = rawToken;
      let trailing = '';
      while (/[.,!?;:)\]]$/.test(cleanUrl)) {
        trailing = cleanUrl.slice(-1) + trailing;
        cleanUrl = cleanUrl.slice(0, -1);
      }
      try {
        const parsed = new URL(cleanUrl);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          const a = document.createElement('a');
          a.href = parsed.href;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = cleanUrl.replace(/^https?:\/\//, '');
          container.append(a);
          if (trailing) container.append(document.createTextNode(trailing));
        } else {
          container.append(document.createTextNode(rawToken));
        }
      } catch {
        container.append(document.createTextNode(rawToken));
      }
    } else if (match[2]) {
      const handle = rawToken.slice(1);
      const a = document.createElement('a');
      a.href = bskyProfileUrl(handle);
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = rawToken;
      container.append(a);
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    container.append(document.createTextNode(text.slice(lastIndex)));
  }
}

let politeTimer = null;

export function announcePolite(message) {
  const region = document.getElementById('live-polite');
  if (!region || !message) return;
  clearTimeout(politeTimer);
  politeTimer = setTimeout(() => {
    region.textContent = '';
    requestAnimationFrame(() => {
      region.textContent = message;
    });
  }, 120);
}

export function announceAssertive(message) {
  const region = document.getElementById('live-assertive');
  if (!region || !message) return;
  region.textContent = '';
  requestAnimationFrame(() => {
    region.textContent = message;
  });
}
