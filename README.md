# deepsky

Explore your Bluesky follower graph and find people you follow or who follow you...and the people who they follow or who follow them...and so on :)
It's a big galaxy out there, have fun!

## What it does

- **Follower & Following Constellation**: Visualizes an ATProto handle's followers and followed accounts in three concentric rings: **Mutuals** (`★`, Saturn ring), **Following** (`↗`), and **Followers** (`↙`).
- **Inspect & Extend**: Click any account to view bio, DID, avatar, shared connections, and latest post link/date, and extend the graph to their followers.
- **Activity & Ranking**: Displays activity status badges (`✦` Active ≤ 7d, `◐` Recent 8–30d, `☾` Inactive > 30d) and orders accounts by shared connections, then activity.
- **Clusters & Semantic Zoom**: Groups large graphs into dynamically scaled Nebula Clusters (with Deep Nebula streaming orbs for very large accounts) and unpacks/loads individual nodes, avatars, and feeds only when zoomed in.
- **Accessible & Offline PWA**: Includes a searchable, paginated Star Directory table, keyboard navigation, reduced-motion support, home-screen installability, and offline viewing of previous graphs.

## Architecture

Zero-dependency, no-build single-page app using vanilla ES modules, HTML5 Canvas 2D, IndexedDB, and a Service Worker (~62 KB gzipped shell).

```text
├── index.html             # Semantic shell, critical inline CSS, Control Panel, Popover & Table Dialog
├── manifest.webmanifest   # PWA install metadata & icons
├── sw.js                  # App-shell precache (CacheFirst), navigations (NetworkFirst), API & opaque CDN avatars (capped StaleWhileRevalidate)
├── styles/main.css        # Layered CSS (@layer), dark-mode tokens, top-layer animations, container-query mobile table
├── icons/                 # SVG & PNG PWA icons (any + maskable)
└── js/
    ├── app.js             # Orchestration: parallel Followers+Follows loading, semantic zoom LOD, cluster compaction & re-ranking
    ├── atproto.js         # Public Bluesky AppView client (getProfile, getFollowers, getFollows, getRelationships, getAuthorFeed), ActivityScheduler & SharedConnectionScanner
    ├── config.js          # Network-adaptive batch, clustering, and concurrency limits (4G vs slow 3G / Save-Data)
    ├── physics.js         # Barnes-Hut Quadtree repulsion, spatial-hash collision, orbital springs, cluster unpack/collapse & snapshot serialization
    ├── renderer.js        # High-DPI Canvas 2D renderer, offscreen starfield, lazy pre-clipped circular avatar sprites, collision-free labels & pointer/keyboard input
    ├── storage.js         # IndexedDB persistence (deepsky-offline-v1) for offline graph snapshots
    ├── ui.js              # Form validation, Control Panel DOM rendering, Saved popover, paginated Star Directory & PWA install prompt
    └── utils.js           # Handle normalization, thumbnail URL rewriting, activity classification, shared/activity comparator & safe DOM text linkification
```

### Data & Performance Model

- **API**: Queries `https://public.api.bsky.app/xrpc` directly without auth; rewrites CDN avatars to `avatar_thumbnail` WebP (~1.8 KB).
- **Physics**: `O(N log N)` Barnes-Hut quadtree with thermal cooling (0% CPU when settled or paused).
- **Network Adaptation**: `getNetworkProfile()` lowers upfront caps, scan budget, and concurrency automatically on 3G / `saveData`; `ActivityScheduler.pruneQueue()` cancels queued feed checks when clusters re-collapse.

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
