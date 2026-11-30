# deepsky

Explore your Bluesky follower graph and find people you follow or who follow you...and the people who they follow or who follow them...and so on :)
It's a big galaxy out there, have fun!

## What it does

- **Follower & Following Constellation**: Visualizes an ATProto profile's connections in three concentric rings: **Mutuals** (`★`, Saturn ring), **Following** (`↗`), and **Followers** (`↙`).
- **Inspect & Extend**: Click any account to view bio, DID, avatar, shared connections, and latest post link/date, and extend the graph to their followers.
- **Sign In & Follow/Unfollow**: Optionally sign in via your ATmosphere account to follow or unfollow accounts directly from the account details panel.
- **Activity & Ranking**: Displays activity status badges (`✦` Active ≤ 7d, `◐` Recent 8–30d, `☾` Inactive > 30d).
- **Clusters & Semantic Zoom**: Groups large graphs into dynamically scaled Nebula Clusters if there are a lot of accounts to display.

## Architecture

Zero-dependency, no-build single-page app using vanilla ES modules, HTML5 Canvas 2D, IndexedDB, and a Service Worker (~62 KB gzipped shell).

```text
├── index.html             # Semantic shell, critical inline CSS, Control Panel, Popover & Table Dialog
├── manifest.webmanifest   # PWA install metadata & icons
├── client-metadata.json   # ATProto OAuth client metadata document (update URLs for HTTPS deploys; localhost uses loopback OAuth automatically)
├── sw.js                  # App-shell precache (CacheFirst), navigations (NetworkFirst), API & opaque CDN avatars (capped StaleWhileRevalidate)
├── styles/main.css        # Layered CSS (@layer), dark-mode tokens, top-layer animations, container-query mobile table
├── icons/                 # SVG & PNG PWA icons (any + maskable)
└── js/
    ├── app.js             # Orchestration: parallel Followers+Follows loading, semantic zoom LOD, cluster compaction & re-ranking
    ├── atproto.js         # Public Bluesky AppView client (getProfile, getFollowers, getFollows, getRelationships, getAuthorFeed), ActivityScheduler & SharedConnectionScanner
    ├── auth.js            # Zero-dependency ATProto OAuth 2.1 client (DID/PDS discovery, PKCE S256, PAR, IndexedDB ES256 DPoP keys, token refresh/revocation) & live Follow/Unfollow writes
    ├── config.js          # Network-adaptive batch, clustering, and concurrency limits (4G vs slow 3G / Save-Data)
    ├── physics.js         # Barnes-Hut Quadtree repulsion, spatial-hash collision, orbital springs, cluster unpack/collapse & snapshot serialization
    ├── renderer.js        # High-DPI Canvas 2D renderer, offscreen starfield, lazy pre-clipped circular avatar sprites, collision-free labels & pointer/keyboard input
    ├── storage.js         # IndexedDB persistence (deepsky-offline-v1) for offline graph snapshots
    ├── ui.js              # Form validation, Control Panel DOM rendering, Saved popover, paginated Star Directory & PWA install prompt
    └── utils.js           # Handle normalization, thumbnail URL rewriting, activity classification, shared/activity comparator & safe DOM text linkification
```

## Run Locally

Serve the directory over HTTP (required for ES modules and the Service Worker):

```sh
python3 -m http.server 8080
```

Or use npx:

```sh
npx -y serve -p 8080
```

Then open `http://localhost:8080`.
