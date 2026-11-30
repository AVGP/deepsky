import { API_BASE } from './config.js';
import { fetchProfile } from './atproto.js';
import { normalizeHandle } from './utils.js';

const AUTH_DB_NAME = 'deepsky-auth-v1';
const AUTH_DB_VERSION = 1;
const STORE_SESSION = 'session';
const STORE_PENDING = 'pending';
const LEGACY_STORAGE_KEY = 'deepsky-session-v1';

const DEFAULT_OAUTH_SCOPE = 'atproto repo:app.bsky.graph.follow';
const FALLBACK_OAUTH_SCOPE = 'atproto transition:generic';
const DEFAULT_ENTRYWAY = 'https://bsky.social';
const PENDING_TTL_MS = 15 * 60 * 1000;

const textEncoder = new TextEncoder();

export class AuthError extends Error {
  constructor(message, { status = 0, code = 'AUTH_ERROR' } = {}) {
    super(message);
    this.name = 'AuthError';
    this.status = status;
    this.code = code;
  }
}

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function jsonToBase64Url(obj) {
  return bytesToBase64Url(textEncoder.encode(JSON.stringify(obj)));
}

function randomBase64Url(byteLength = 32) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

async function sha256Base64Url(str) {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(str));
  return bytesToBase64Url(new Uint8Array(digest));
}

function normalizeHtu(rawUrl) {
  const u = new URL(rawUrl);
  return `${u.origin}${u.pathname}`;
}

function sanitizeHttpsOrigin(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
    if (parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

/**
 * Generates a non-extractable ECDSA P-256 keypair for RFC 9449 DPoP proofs.
 * The private CryptoKey stays non-extractable inside IndexedDB via structured clone.
 */
export async function generateDpopKeyPair() {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify'],
  );
  const exported = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  const publicJwk = {
    kty: exported.kty,
    crv: exported.crv,
    x: exported.x,
    y: exported.y,
  };
  return { privateKey: keyPair.privateKey, publicJwk };
}

/**
 * Signs an RFC 9449 DPoP proof JWT (ES256) bound to `method`, normalized `url`,
 * optional server `nonce`, and optional `accessToken` (`ath` claim for PDS calls).
 */
export async function createDpopProof({
  privateKey,
  publicJwk,
  method,
  url,
  nonce = '',
  accessToken = '',
}) {
  const header = {
    typ: 'dpop+jwt',
    alg: 'ES256',
    jwk: publicJwk,
  };
  const payload = {
    jti: randomBase64Url(16),
    htm: method.toUpperCase(),
    htu: normalizeHtu(url),
    iat: Math.floor(Date.now() / 1000),
  };
  if (nonce) {
    payload.nonce = nonce;
  }
  if (accessToken) {
    payload.ath = await sha256Base64Url(accessToken);
  }

  const signingInput = `${jsonToBase64Url(header)}.${jsonToBase64Url(payload)}`;
  const sigBuffer = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    textEncoder.encode(signingInput),
  );
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(sigBuffer))}`;
}

async function resolveDidFromHandle(handle) {
  const url = `${API_BASE}/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`;
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) return null;
  const data = await res.json();
  return typeof data?.did === 'string' ? data.did : null;
}

async function fetchDidDocument(did) {
  let docUrl = '';
  if (did.startsWith('did:plc:')) {
    docUrl = `https://plc.directory/${encodeURIComponent(did)}`;
  } else if (did.startsWith('did:web:')) {
    const domain = did.slice('did:web:'.length).split(':')[0];
    if (domain) docUrl = `https://${domain}/.well-known/did.json`;
  }
  if (!docUrl) return null;

  const res = await fetch(docUrl, { headers: { Accept: 'application/json' } });
  if (!res.ok) return null;
  return res.json();
}

export async function resolvePdsForDid(did) {
  const doc = await fetchDidDocument(did);
  const services = Array.isArray(doc?.service) ? doc.service : [];
  const pds = services.find(
    (s) => s?.id === '#atproto_pds' || s?.type === 'AtprotoPersonalDataServer',
  );
  return sanitizeHttpsOrigin(pds?.serviceEndpoint) || '';
}

async function fetchProtectedResourceMetadata(pdsOrigin) {
  const res = await fetch(`${pdsOrigin}/.well-known/oauth-protected-resource`, {
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });
  if (!res.ok) return null;
  const data = await res.json();
  if (!data || !Array.isArray(data.authorization_servers) || !data.authorization_servers.length) {
    return null;
  }
  return data;
}

async function fetchAuthServerMetadata(issuerOrigin) {
  const res = await fetch(`${issuerOrigin}/.well-known/oauth-authorization-server`, {
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new AuthError(`Could not load OAuth metadata from ${issuerOrigin}.`, {
      status: res.status,
      code: 'DISCOVERY_FAILED',
    });
  }
  const meta = await res.json();
  if (
    !meta ||
    meta.issuer !== issuerOrigin ||
    !meta.authorization_endpoint ||
    !meta.token_endpoint ||
    !meta.pushed_authorization_request_endpoint
  ) {
    throw new AuthError(`Invalid ATProto OAuth server metadata at ${issuerOrigin}.`, {
      code: 'INVALID_AS_METADATA',
    });
  }
  return meta;
}

/**
 * Discovers the ATProto OAuth Authorization Server for a handle, DID, or PDS/Entryway URL.
 */
export async function discoverAuthServer(rawInput) {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) {
    throw new AuthError('Enter your Bluesky / ATProto handle (e.g. splitti.online) or PDS URL.');
  }

  // Case 1: Direct PDS or Entryway URL (e.g. https://bsky.social or https://eurosky.social)
  if (/^https?:\/\//i.test(trimmed)) {
    const origin = sanitizeHttpsOrigin(trimmed);
    if (!origin) {
      throw new AuthError('Server URL must be a valid https:// address (e.g. https://bsky.social).');
    }
    const resourceMeta = await fetchProtectedResourceMetadata(origin).catch(() => null);
    const issuer = resourceMeta
      ? sanitizeHttpsOrigin(resourceMeta.authorization_servers[0])
      : origin;
    if (!issuer) {
      throw new AuthError(`No valid OAuth authorization server found at ${origin}.`);
    }
    const metadata = await fetchAuthServerMetadata(issuer);
    return {
      issuer,
      metadata,
      pdsUrl: resourceMeta ? origin : '',
      loginHint: '',
      expectedDid: null,
    };
  }

  // Case 2: ATProto handle or DID
  const clean = normalizeHandle(trimmed);
  if (!clean) {
    throw new AuthError('Enter a valid handle like splitti.online or a DID.');
  }

  const did = clean.startsWith('did:') ? clean : await resolveDidFromHandle(clean);
  if (!did) {
    throw new AuthError(`Could not resolve ATProto account "${clean}". Check the handle spelling.`);
  }

  const pdsUrl = await resolvePdsForDid(did);
  if (!pdsUrl) {
    throw new AuthError(`Could not locate the Personal Data Server for ${clean}.`);
  }

  const resourceMeta = await fetchProtectedResourceMetadata(pdsUrl);
  if (!resourceMeta) {
    throw new AuthError(`Your PDS (${pdsUrl}) does not advertise ATProto OAuth metadata.`);
  }
  const issuer = sanitizeHttpsOrigin(resourceMeta.authorization_servers[0]);
  if (!issuer) {
    throw new AuthError(`Invalid authorization server advertised by ${pdsUrl}.`);
  }

  const metadata = await fetchAuthServerMetadata(issuer);
  return {
    issuer,
    metadata,
    pdsUrl,
    loginHint: clean.startsWith('did:') ? '' : clean,
    expectedDid: did,
  };
}

/**
 * Verifies per ATProto OAuth spec that `subDid` is actually hosted on a PDS
 * trusting `expectedIssuer` (prevents authorization server mix-up / impersonation).
 */
export async function verifyDidIssuerBinding(subDid, expectedIssuer) {
  if (!subDid || !subDid.startsWith('did:')) {
    throw new AuthError('OAuth token response did not contain a valid ATProto DID.', {
      code: 'INVALID_SUB',
    });
  }
  const pdsUrl = await resolvePdsForDid(subDid);
  if (!pdsUrl) {
    throw new AuthError(`Could not verify PDS for ${subDid}.`, { code: 'DID_VERIFICATION_FAILED' });
  }
  const resourceMeta = await fetchProtectedResourceMetadata(pdsUrl);
  const trustedServers = Array.isArray(resourceMeta?.authorization_servers)
    ? resourceMeta.authorization_servers.map((s) => sanitizeHttpsOrigin(s))
    : [];
  if (!trustedServers.includes(expectedIssuer)) {
    throw new AuthError('Authorization server is not authorized for this ATProto account.', {
      code: 'ISSUER_MISMATCH',
    });
  }
  return pdsUrl;
}

/**
 * Tiny zero-dependency IndexedDB key/value wrapper capable of persisting non-extractable CryptoKeys.
 */
class AuthStore {
  constructor() {
    this.dbPromise = null;
    this.memSession = null;
    this.memPending = new Map();
  }

  #open() {
    if (this.dbPromise) return this.dbPromise;
    if (typeof indexedDB === 'undefined') {
      return Promise.resolve(null);
    }
    this.dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(AUTH_DB_NAME, AUTH_DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_SESSION)) {
            db.createObjectStore(STORE_SESSION);
          }
          if (!db.objectStoreNames.contains(STORE_PENDING)) {
            db.createObjectStore(STORE_PENDING);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return this.dbPromise;
  }

  async getSession() {
    const db = await this.#open();
    if (!db) return this.memSession;
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_SESSION, 'readonly');
      const req = tx.objectStore(STORE_SESSION).get('current');
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(this.memSession);
    });
  }

  async putSession(session) {
    this.memSession = session || null;
    const db = await this.#open();
    if (!db) return;
    await new Promise((resolve) => {
      const tx = db.transaction(STORE_SESSION, 'readwrite');
      const store = tx.objectStore(STORE_SESSION);
      if (session) store.put(session, 'current');
      else store.delete('current');
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  async putPending(state, record) {
    this.memPending.set(state, record);
    const db = await this.#open();
    if (!db) return;
    await new Promise((resolve) => {
      const tx = db.transaction(STORE_PENDING, 'readwrite');
      tx.objectStore(STORE_PENDING).put(record, state);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  async takePending(state) {
    const mem = this.memPending.get(state) || null;
    this.memPending.delete(state);
    const db = await this.#open();
    if (!db) return mem;
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_PENDING, 'readwrite');
      const store = tx.objectStore(STORE_PENDING);
      const getReq = store.get(state);
      getReq.onsuccess = () => {
        const val = getReq.result || mem;
        store.delete(state);
        resolve(val);
      };
      getReq.onerror = () => resolve(mem);
    });
  }

  async clearExpiredPending() {
    const cutoff = Date.now() - PENDING_TTL_MS;
    for (const [k, v] of this.memPending.entries()) {
      if ((v?.createdAt || 0) < cutoff) this.memPending.delete(k);
    }
    const db = await this.#open();
    if (!db) return;
    await new Promise((resolve) => {
      const tx = db.transaction(STORE_PENDING, 'readwrite');
      const store = tx.objectStore(STORE_PENDING);
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        if ((cursor.value?.createdAt || 0) < cutoff) {
          cursor.delete();
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }
}

export function isLoopbackHost(hostname) {
  return hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1' || hostname === 'localhost';
}

export function buildLoopbackClientId(redirectUri, scope) {
  const qs = new URLSearchParams({ redirect_uri: redirectUri, scope }).toString();
  return `http://localhost?${qs}`;
}

export class AuthClient {
  constructor({ onSessionChange, store = null } = {}) {
    this.onSessionChange = onSessionChange;
    this.store = store || new AuthStore();
    this.session = null;
    // Map<targetDid, followRecordUri | null> (null = confirmed not following)
    this.followUris = new Map();
    this.inFlightChecks = new Map();
    this.refreshPromise = null;
  }

  isSignedIn() {
    return Boolean(this.session?.did && this.session?.accessToken && this.session?.dpopPrivateKey);
  }

  getSession() {
    return this.session;
  }

  getCachedFollowState(targetDid) {
    if (!this.isSignedIn() || !targetDid || targetDid === this.session.did) {
      return { known: true, following: false, uri: null };
    }
    if (!this.followUris.has(targetDid)) {
      return { known: false, following: false, uri: null };
    }
    const uri = this.followUris.get(targetDid);
    return { known: true, following: Boolean(uri), uri: uri || null };
  }

  async #setSession(next) {
    this.session = next || null;
    await this.store.putSession(this.session);
    this.onSessionChange?.(this.session);
  }

  #getNonce(origin) {
    return this.session?.nonces?.[origin] || '';
  }

  async #recordNonce(origin, nonce) {
    if (!nonce || !this.session) return;
    if (this.session.nonces?.[origin] === nonce) return;
    this.session = {
      ...this.session,
      nonces: { ...(this.session.nonces || {}), [origin]: nonce },
    };
    await this.store.putSession(this.session);
  }

  /**
   * Restores any persisted OAuth session from IndexedDB, cleans legacy App Password storage,
   * and finishes an OAuth redirect callback (`?code=&state=&iss=`) or localhost→127.0.0.1 handoff.
   */
  async init() {
    try {
      localStorage.removeItem(LEGACY_STORAGE_KEY);
    } catch {
      // Ignore private-mode storage restrictions
    }

    await this.store.clearExpiredPending();

    const stored = await this.store.getSession();
    if (stored?.did && stored?.accessToken && stored?.dpopPrivateKey && stored?.pdsUrl) {
      this.session = stored;
      this.onSessionChange?.(this.session);
    }

    const params = new URLSearchParams(window.location.search);

    // 1. Complete OAuth callback if returning from Authorization Server
    if (params.has('state') && (params.has('code') || params.has('error'))) {
      return this.#handleCallbackFromLocation(params);
    }

    // 2. Continue seamless localhost -> 127.0.0.1 loopback handoff
    if (params.has('oauth_start')) {
      const target = params.get('oauth_start') || '';
      const cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete('oauth_start');
      window.history.replaceState({}, '', cleanUrl);
      if (target) {
        return { action: 'resume_oauth_start', identifier: target };
      }
    }

    return { action: 'idle' };
  }

  async #resolveClientConfig(preferredScope = DEFAULT_OAUTH_SCOPE) {
    const { protocol, hostname, origin, pathname } = window.location;
    const redirectUri = `${origin}${pathname}`;

    if (hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1') {
      return {
        isLoopback: true,
        redirectUri,
        scope: preferredScope,
        clientId: buildLoopbackClientId(redirectUri, preferredScope),
      };
    }

    if (protocol === 'https:') {
      const clientId = new URL('./client-metadata.json', window.location.href).href;
      let meta = null;
      try {
        const res = await fetch(clientId, { headers: { Accept: 'application/json' }, cache: 'no-store' });
        if (res.ok) meta = await res.json();
      } catch {
        // Handled below
      }
      if (!meta || meta.client_id !== clientId) {
        throw new AuthError(
          `Update client-metadata.json on this HTTPS host so client_id equals "${clientId}" and redirect_uris includes "${redirectUri}".`,
          { code: 'CLIENT_METADATA_MISMATCH' },
        );
      }
      const allowedRedirects = Array.isArray(meta.redirect_uris) ? meta.redirect_uris : [];
      const chosenRedirect = allowedRedirects.includes(redirectUri)
        ? redirectUri
        : allowedRedirects[0];
      if (!chosenRedirect) {
        throw new AuthError('client-metadata.json is missing redirect_uris.', {
          code: 'CLIENT_METADATA_MISMATCH',
        });
      }
      return {
        isLoopback: false,
        redirectUri: chosenRedirect,
        scope: typeof meta.scope === 'string' && meta.scope.trim() ? meta.scope.trim() : preferredScope,
        clientId,
      };
    }

    throw new AuthError(
      'ATProto OAuth requires either HTTPS (with client-metadata.json) or loopback http://127.0.0.1.',
      { code: 'UNSUPPORTED_ORIGIN' },
    );
  }

  async #dpopFormPost(url, formParams, { privateKey, publicJwk, initialNonce = '' }) {
    let nonce = initialNonce;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const proof = await createDpopProof({
        privateKey,
        publicJwk,
        method: 'POST',
        url,
        nonce,
      });

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          DPoP: proof,
        },
        body: new URLSearchParams(formParams),
      });

      const freshNonce = res.headers.get('dpop-nonce') || '';
      if (freshNonce) nonce = freshNonce;

      let body = null;
      try {
        body = await res.json();
      } catch {
        // Non-JSON or empty response (e.g. revocation endpoint)
      }

      const needsNonce =
        attempt === 0 &&
        freshNonce &&
        (body?.error === 'use_dpop_nonce' ||
          (res.headers.get('www-authenticate') || '').includes('use_dpop_nonce'));

      if (needsNonce) {
        continue;
      }

      return { response: res, body, nonce };
    }

    throw new AuthError('DPoP nonce negotiation failed.');
  }

  /**
   * Starts the ATProto OAuth 2.1 flow (PKCE + PAR + DPoP) and redirects to the user's PDS / Auth Server.
   * Accepts a Bluesky/ATProto handle (e.g. `splitti.online`), DID, or PDS/Entryway URL (`https://bsky.social`).
   */
  async beginOAuthSignIn(rawIdentifier = DEFAULT_ENTRYWAY, { currentHandle = '' } = {}) {
    if (!navigator.onLine) {
      throw new AuthError('You are offline — reconnect to sign in.');
    }

    const input = String(rawIdentifier || '').trim() || DEFAULT_ENTRYWAY;

    // ATProto loopback OAuth mandates 127.0.0.1 (not "localhost") as redirect_uri.
    // Hop to 127.0.0.1 BEFORE generating PKCE/DPoP state so IndexedDB stays on the callback origin!
    if (window.location.hostname === 'localhost') {
      const target = new URL(window.location.href);
      target.hostname = '127.0.0.1';
      target.searchParams.set('oauth_start', input);
      if (currentHandle && !target.searchParams.has('handle')) {
        target.searchParams.set('handle', currentHandle);
      }
      window.location.assign(target.toString());
      return { redirected: true, reason: 'loopback_origin_handoff' };
    }

    const discovered = await discoverAuthServer(input);
    let clientCfg = await this.#resolveClientConfig(DEFAULT_OAUTH_SCOPE);

    const { privateKey, publicJwk } = await generateDpopKeyPair();
    const state = randomBase64Url(24);
    const codeVerifier = randomBase64Url(32);
    const codeChallenge = await sha256Base64Url(codeVerifier);

    const buildParParams = (cfg) => {
      const params = {
        client_id: cfg.clientId,
        redirect_uri: cfg.redirectUri,
        response_type: 'code',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        state,
        scope: cfg.scope,
      };
      if (discovered.loginHint) {
        params.login_hint = discovered.loginHint;
      }
      return params;
    };

    const parEndpoint = discovered.metadata.pushed_authorization_request_endpoint;
    let par = await this.#dpopFormPost(parEndpoint, buildParParams(clientCfg), {
      privateKey,
      publicJwk,
    });

    // Compatibility fallback for older third-party PDSes that haven't enabled granular repo scopes yet
    if (
      !par.response.ok &&
      par.body?.error === 'invalid_scope' &&
      clientCfg.isLoopback &&
      clientCfg.scope !== FALLBACK_OAUTH_SCOPE
    ) {
      clientCfg = await this.#resolveClientConfig(FALLBACK_OAUTH_SCOPE);
      par = await this.#dpopFormPost(parEndpoint, buildParParams(clientCfg), {
        privateKey,
        publicJwk,
        initialNonce: par.nonce,
      });
    }

    if (!par.response.ok || !par.body?.request_uri) {
      throw new AuthError(
        par.body?.error_description ||
          par.body?.error ||
          `Authorization server rejected sign-in request (${par.response.status}).`,
        { status: par.response.status, code: par.body?.error || 'PAR_FAILED' },
      );
    }

    await this.store.putPending(state, {
      state,
      codeVerifier,
      clientId: clientCfg.clientId,
      redirectUri: clientCfg.redirectUri,
      scope: clientCfg.scope,
      issuer: discovered.issuer,
      tokenEndpoint: discovered.metadata.token_endpoint,
      revocationEndpoint: discovered.metadata.revocation_endpoint || '',
      dpopPrivateKey: privateKey,
      dpopPublicJwk: publicJwk,
      authServerNonce: par.nonce || '',
      returnHandle: currentHandle || new URLSearchParams(window.location.search).get('handle') || '',
      createdAt: Date.now(),
    });

    const authorizeUrl = new URL(discovered.metadata.authorization_endpoint);
    authorizeUrl.searchParams.set('client_id', clientCfg.clientId);
    authorizeUrl.searchParams.set('request_uri', par.body.request_uri);

    window.location.assign(authorizeUrl.toString());
    return { redirected: true, authorizeUrl: authorizeUrl.toString() };
  }

  async #handleCallbackFromLocation(params) {
    const code = params.get('code') || '';
    const state = params.get('state') || '';
    const iss = params.get('iss') || '';
    const oauthError = params.get('error') || '';
    const oauthErrorDesc = params.get('error_description') || '';

    const pending = state ? await this.store.takePending(state) : null;

    // Strip sensitive OAuth query params immediately while preserving any explored ?handle=
    const cleanUrl = new URL(window.location.href);
    for (const key of ['code', 'state', 'iss', 'error', 'error_description']) {
      cleanUrl.searchParams.delete(key);
    }
    if (pending?.returnHandle && !cleanUrl.searchParams.has('handle')) {
      cleanUrl.searchParams.set('handle', pending.returnHandle);
    }
    window.history.replaceState({}, '', cleanUrl);

    if (oauthError) {
      const msg = oauthError === 'access_denied'
        ? 'Sign-in was cancelled on your ATProto server.'
        : oauthErrorDesc || `Sign-in failed (${oauthError}).`;
      return { action: 'callback_error', error: msg };
    }

    try {
      const session = await this.completeOAuthCallback({ code, state, iss, pending });
      return { action: 'signed_in', session, returnHandle: pending?.returnHandle || '' };
    } catch (err) {
      return {
        action: 'callback_error',
        error: err?.message || 'Could not finish ATProto sign-in. Please try again.',
      };
    }
  }

  /**
   * Validates callback `state` + `iss`, exchanges authorization `code` with PKCE + DPoP,
   * and verifies `sub` DID → PDS → Authorization Server issuer binding.
   */
  async completeOAuthCallback({ code, state, iss, pending: providedPending = null }) {
    const pending = providedPending || (state ? await this.store.takePending(state) : null);
    if (!pending) {
      throw new AuthError('Sign-in session expired or did not match. Please try signing in again.', {
        code: 'INVALID_STATE',
      });
    }
    if (Date.now() - (pending.createdAt || 0) > PENDING_TTL_MS) {
      throw new AuthError('Sign-in attempt timed out. Please try again.', { code: 'EXPIRED_STATE' });
    }
    if (!iss || iss !== pending.issuer) {
      throw new AuthError('OAuth issuer mismatch detected. Sign-in aborted for security.', {
        code: 'ISSUER_MISMATCH',
      });
    }
    if (!code) {
      throw new AuthError('Missing OAuth authorization code.', { code: 'MISSING_CODE' });
    }

    const tokenResult = await this.#dpopFormPost(
      pending.tokenEndpoint,
      {
        grant_type: 'authorization_code',
        code,
        redirect_uri: pending.redirectUri,
        client_id: pending.clientId,
        code_verifier: pending.codeVerifier,
      },
      {
        privateKey: pending.dpopPrivateKey,
        publicJwk: pending.dpopPublicJwk,
        initialNonce: pending.authServerNonce || '',
      },
    );

    if (!tokenResult.response.ok || !tokenResult.body?.access_token) {
      throw new AuthError(
        tokenResult.body?.error_description ||
          tokenResult.body?.error ||
          `Token exchange failed (${tokenResult.response.status}).`,
        { status: tokenResult.response.status, code: tokenResult.body?.error || 'TOKEN_EXCHANGE_FAILED' },
      );
    }

    const data = tokenResult.body;
    if (String(data.token_type || '').toLowerCase() !== 'dpop') {
      throw new AuthError('Authorization server did not issue a DPoP-bound token.', {
        code: 'INVALID_TOKEN_TYPE',
      });
    }

    // Mandatory ATProto OAuth check: verify `sub` DID's PDS actually trusts `pending.issuer`
    const verifiedPdsUrl = await verifyDidIssuerBinding(data.sub, pending.issuer);

    let handle = data.sub;
    let displayName = data.sub;
    let avatar = '';
    try {
      const profile = await fetchProfile(data.sub);
      handle = profile.handle || handle;
      displayName = profile.displayName || handle;
      avatar = profile.avatar || '';
    } catch {
      // Non-fatal: session still works with DID
    }

    const expiresInSec = typeof data.expires_in === 'number' ? data.expires_in : 300;
    const authOrigin = new URL(pending.tokenEndpoint).origin;

    const nextSession = {
      did: data.sub,
      handle,
      displayName,
      avatar,
      pdsUrl: verifiedPdsUrl,
      issuer: pending.issuer,
      clientId: pending.clientId,
      tokenEndpoint: pending.tokenEndpoint,
      revocationEndpoint: pending.revocationEndpoint || '',
      scope: data.scope || pending.scope,
      accessToken: data.access_token,
      refreshToken: data.refresh_token || '',
      expiresAt: Date.now() + expiresInSec * 1000,
      dpopPrivateKey: pending.dpopPrivateKey,
      dpopPublicJwk: pending.dpopPublicJwk,
      nonces: tokenResult.nonce ? { [`as:${authOrigin}`]: tokenResult.nonce } : {},
    };

    this.followUris.clear();
    this.inFlightChecks.clear();
    await this.#setSession(nextSession);
    return nextSession;
  }

  async signOut() {
    const current = this.session;
    this.followUris.clear();
    this.inFlightChecks.clear();
    await this.#setSession(null);

    if (
      current?.revocationEndpoint &&
      (current?.refreshToken || current?.accessToken) &&
      current?.dpopPrivateKey &&
      navigator.onLine
    ) {
      try {
        const authOrigin = new URL(current.revocationEndpoint).origin;
        await this.#dpopFormPost(
          current.revocationEndpoint,
          {
            client_id: current.clientId,
            token: current.refreshToken || current.accessToken,
          },
          {
            privateKey: current.dpopPrivateKey,
            publicJwk: current.dpopPublicJwk,
            initialNonce: current.nonces?.[`as:${authOrigin}`] || '',
          },
        );
      } catch {
        // Best-effort remote token revocation
      }
    }
  }

  async #refreshAccessToken() {
    if (this.refreshPromise) return this.refreshPromise;
    if (!this.session?.refreshToken || !this.session?.tokenEndpoint || !this.session?.dpopPrivateKey) {
      await this.#setSession(null);
      return false;
    }

    this.refreshPromise = (async () => {
      try {
        const authKey = `as:${new URL(this.session.tokenEndpoint).origin}`;
        const result = await this.#dpopFormPost(
          this.session.tokenEndpoint,
          {
            grant_type: 'refresh_token',
            refresh_token: this.session.refreshToken,
            client_id: this.session.clientId,
          },
          {
            privateKey: this.session.dpopPrivateKey,
            publicJwk: this.session.dpopPublicJwk,
            initialNonce: this.#getNonce(authKey),
          },
        );

        if (!result.response.ok || !result.body?.access_token) {
          await this.#setSession(null);
          return false;
        }

        const expiresInSec = typeof result.body.expires_in === 'number' ? result.body.expires_in : 300;
        const nextNonces = { ...(this.session.nonces || {}) };
        if (result.nonce) nextNonces[authKey] = result.nonce;

        await this.#setSession({
          ...this.session,
          accessToken: result.body.access_token,
          refreshToken: result.body.refresh_token || this.session.refreshToken,
          scope: result.body.scope || this.session.scope,
          expiresAt: Date.now() + expiresInSec * 1000,
          nonces: nextNonces,
        });
        return true;
      } catch {
        return false;
      } finally {
        this.refreshPromise = null;
      }
    })();

    return this.refreshPromise;
  }

  async #authorizedPdsPost(method, payload, { allowRefresh = true } = {}) {
    if (!this.isSignedIn()) {
      throw new AuthError('Please sign in first.', { code: 'NOT_SIGNED_IN' });
    }
    if (!navigator.onLine) {
      throw new AuthError('You are offline — reconnect to update follows.', { code: 'OFFLINE' });
    }

    // Proactively refresh shortly before expiry
    if (allowRefresh && this.session.expiresAt && Date.now() >= this.session.expiresAt - 20_000) {
      const refreshed = await this.#refreshAccessToken();
      if (!refreshed) {
        throw new AuthError('Your session expired. Please sign in again.', {
          status: 401,
          code: 'SESSION_EXPIRED',
        });
      }
    }

    const url = `${this.session.pdsUrl}/xrpc/${method}`;
    const pdsKey = `pds:${new URL(url).origin}`;
    let nonce = this.#getNonce(pdsKey);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const proof = await createDpopProof({
        privateKey: this.session.dpopPrivateKey,
        publicJwk: this.session.dpopPublicJwk,
        method: 'POST',
        url,
        nonce,
        accessToken: this.session.accessToken,
      });

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `DPoP ${this.session.accessToken}`,
          DPoP: proof,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
      });

      const freshNonce = res.headers.get('dpop-nonce') || '';
      if (freshNonce) {
        nonce = freshNonce;
        await this.#recordNonce(pdsKey, freshNonce);
      }

      let body = null;
      try {
        body = await res.json();
      } catch {
        // Empty response (e.g., deleteRecord may return 200 empty body)
      }

      if (res.ok) return body;

      const wwwAuth = res.headers.get('www-authenticate') || '';
      const needsNonce =
        attempt === 0 &&
        freshNonce &&
        (body?.error === 'use_dpop_nonce' || wwwAuth.includes('use_dpop_nonce'));

      if (needsNonce) {
        continue;
      }

      const tokenExpired =
        res.status === 401 &&
        (body?.error === 'ExpiredToken' ||
          body?.error === 'InvalidToken' ||
          body?.error === 'invalid_token' ||
          wwwAuth.includes('invalid_token'));

      if (tokenExpired && allowRefresh) {
        const refreshed = await this.#refreshAccessToken();
        if (refreshed) {
          return this.#authorizedPdsPost(method, payload, { allowRefresh: false });
        }
        throw new AuthError('Your session expired. Please sign in again.', {
          status: 401,
          code: 'SESSION_EXPIRED',
        });
      }

      throw new AuthError(body?.message || body?.error_description || `ATProto request failed (${res.status}).`, {
        status: res.status,
        code: body?.error || 'REQUEST_FAILED',
      });
    }

    throw new AuthError('Could not complete authenticated request to your PDS.');
  }

  /**
   * Checks whether the signed-in user currently follows `targetDid`,
   * caching the exact at:// follow record URI required for unfollowing.
   */
  async checkFollowStatus(targetDid, { force = false } = {}) {
    if (!this.isSignedIn() || !targetDid || targetDid === this.session.did) {
      return { known: true, failed: false, following: false, uri: null };
    }
    if (!force && this.followUris.has(targetDid)) {
      const uri = this.followUris.get(targetDid);
      return { known: true, failed: false, following: Boolean(uri), uri: uri || null };
    }
    if (!navigator.onLine) {
      return { known: false, failed: false, following: false, uri: null };
    }

    if (this.inFlightChecks.has(targetDid)) {
      return this.inFlightChecks.get(targetDid);
    }

    const viewerDid = this.session.did;
    const promise = (async () => {
      try {
        const url = new URL(`${API_BASE}/app.bsky.graph.getRelationships`);
        url.searchParams.set('actor', viewerDid);
        url.searchParams.append('others', targetDid);

        const res = await fetch(url.toString(), {
          headers: { Accept: 'application/json' },
          cache: 'no-store',
        });
        if (!res.ok) return { known: false, failed: true, following: false, uri: null };
        const data = await res.json();
        const rel = Array.isArray(data?.relationships)
          ? data.relationships.find((r) => r?.did === targetDid)
          : null;
        const uri = typeof rel?.following === 'string' && rel.following ? rel.following : null;
        if (this.session?.did === viewerDid) {
          this.followUris.set(targetDid, uri);
        }
        return { known: true, failed: false, following: Boolean(uri), uri };
      } catch {
        return { known: false, failed: true, following: false, uri: null };
      } finally {
        this.inFlightChecks.delete(targetDid);
      }
    })();

    this.inFlightChecks.set(targetDid, promise);
    return promise;
  }

  async follow(targetDid) {
    if (!this.isSignedIn()) {
      throw new AuthError('Please sign in to follow accounts.');
    }
    if (!targetDid || targetDid === this.session.did) return null;

    const result = await this.#authorizedPdsPost('com.atproto.repo.createRecord', {
      repo: this.session.did,
      collection: 'app.bsky.graph.follow',
      record: {
        $type: 'app.bsky.graph.follow',
        subject: targetDid,
        createdAt: new Date().toISOString(),
      },
    });

    const uri = result?.uri || null;
    if (uri) {
      this.followUris.set(targetDid, uri);
    }
    return uri;
  }

  async unfollow(targetDid) {
    if (!this.isSignedIn()) {
      throw new AuthError('Please sign in to unfollow accounts.');
    }
    if (!targetDid || targetDid === this.session.did) return false;

    let uri = this.followUris.get(targetDid);
    if (!uri) {
      const checked = await this.checkFollowStatus(targetDid, { force: true });
      uri = checked.uri;
    }

    if (!uri) {
      this.followUris.set(targetDid, null);
      return true;
    }

    const match = /^at:\/\/([^/]+)\/app\.bsky\.graph\.follow\/([^/]+)$/.exec(uri);
    if (!match) {
      throw new AuthError('Could not locate follow record to remove.');
    }
    const rkey = match[2];

    await this.#authorizedPdsPost('com.atproto.repo.deleteRecord', {
      repo: this.session.did,
      collection: 'app.bsky.graph.follow',
      rkey,
    });

    this.followUris.set(targetDid, null);
    return true;
  }
}
