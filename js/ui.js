import { GRAPH_LIMITS } from './config.js';
import { getRelationKind } from './physics.js';
import {
  STATUS_META,
  bskyProfileUrl,
  formatCompactNumber,
  formatFullDate,
  formatRelativeDate,
  formatShortDate,
  isValidHandleOrDid,
  normalizeHandle,
  renderRichText,
} from './utils.js';

export class UIController {
  constructor(handlers) {
    this.handlers = handlers;
    this.deferredInstallPrompt = null;
    this.currentSelectedDid = null;
    this.directoryFiltered = [];
    this.directoryRenderedCount = 0;

    this.els = {
      form: document.getElementById('handle-form'),
      input: document.getElementById('handle-input'),
      feedback: document.getElementById('handle-feedback'),
      exploreBtn: document.getElementById('explore-btn'),

      networkBadge: document.getElementById('network-badge'),
      networkBadgeText: document.getElementById('network-badge-text'),
      historyBtn: document.getElementById('history-btn'),
      historyPopover: document.getElementById('history-popover'),
      historyList: document.getElementById('history-list'),
      historyEmpty: document.getElementById('history-empty'),
      savedCount: document.getElementById('saved-count'),
      iosInstallHint: document.getElementById('ios-install-hint'),

      directoryBtn: document.getElementById('directory-btn'),
      directoryDialog: document.getElementById('directory-dialog'),
      directoryBody: document.getElementById('directory-body'),
      directorySubtitle: document.getElementById('directory-subtitle'),
      directoryFilter: document.getElementById('directory-filter'),
      relationFilterGroup: document.getElementById('relation-filter-group'),
      directoryTbody: document.getElementById('directory-tbody'),
      directoryFooter: document.getElementById('directory-footer'),
      directoryPageStatus: document.getElementById('directory-page-status'),
      directoryMoreBtn: document.getElementById('directory-more-btn'),

      installBtn: document.getElementById('install-btn'),
      authBtn: document.getElementById('auth-btn'),
      accountBtn: document.getElementById('account-btn'),
      accountAvatar: document.getElementById('account-avatar'),
      accountHandle: document.getElementById('account-handle'),
      accountPopover: document.getElementById('account-popover'),
      accountPopoverAvatar: document.getElementById('account-popover-avatar'),
      accountPopoverName: document.getElementById('account-popover-name'),
      accountPopoverHandle: document.getElementById('account-popover-handle'),
      accountPopoverPds: document.getElementById('account-popover-pds'),
      myGalaxyBtn: document.getElementById('my-galaxy-btn'),
      signoutBtn: document.getElementById('signout-btn'),

      authDialog: document.getElementById('auth-dialog'),
      authForm: document.getElementById('auth-form'),
      authIdentifier: document.getElementById('auth-identifier'),
      authError: document.getElementById('auth-error'),
      authSubmitBtn: document.getElementById('auth-submit-btn'),
      authBskyBtn: document.getElementById('auth-bsky-btn'),

      welcomeOverlay: document.getElementById('welcome-overlay'),
      welcomeSaved: document.getElementById('welcome-saved'),
      welcomeSavedList: document.getElementById('welcome-saved-list'),

      progressToast: document.getElementById('progress-toast'),
      progressText: document.getElementById('progress-text'),
      zoomHint: document.getElementById('zoom-hint'),
      legendClusterItem: document.getElementById('legend-cluster-item'),
      tooltip: document.getElementById('node-tooltip'),
      graphCounts: document.getElementById('graph-counts'),

      zoomInBtn: document.getElementById('zoom-in-btn'),
      zoomOutBtn: document.getElementById('zoom-out-btn'),
      resetViewBtn: document.getElementById('reset-view-btn'),
      toggleMotionBtn: document.getElementById('toggle-motion-btn'),
      iconPause: document.getElementById('icon-pause'),
      iconPlay: document.getElementById('icon-play'),

      panel: document.getElementById('control-panel'),
      panelKicker: document.getElementById('panel-kicker'),
      closePanelBtn: document.getElementById('close-panel-btn'),
      panelAvatarFrame: document.getElementById('panel-avatar-frame'),
      panelAvatar: document.getElementById('panel-avatar'),
      panelStatusBadge: document.getElementById('panel-status-badge'),
      panelName: document.getElementById('panel-name'),
      panelHandleLink: document.getElementById('panel-handle-link'),
      panelBadges: document.getElementById('panel-badges'),
      panelBio: document.getElementById('panel-bio'),
      statFollowers: document.getElementById('stat-followers'),
      statFollows: document.getElementById('stat-follows'),
      statPosts: document.getElementById('stat-posts'),
      statShared: document.getElementById('stat-shared'),
      panelSharedPreview: document.getElementById('panel-shared-preview'),
      panelDid: document.getElementById('panel-did'),
      copyDidBtn: document.getElementById('copy-did-btn'),
      panelPostDate: document.getElementById('panel-post-date'),
      panelPostMeta: document.getElementById('panel-post-meta'),
      panelPostText: document.getElementById('panel-post-text'),
      panelPostLink: document.getElementById('panel-post-link'),
      followBtn: document.getElementById('follow-btn'),
      followBtnIcon: document.getElementById('follow-btn-icon'),
      followBtnLabel: document.getElementById('follow-btn-label'),
      panelFollowError: document.getElementById('panel-follow-error'),
      extendBtn: document.getElementById('extend-btn'),
      extendBtnLabel: document.getElementById('extend-btn-label'),
      recenterRootBtn: document.getElementById('recenter-root-btn'),
      panelExpandNote: document.getElementById('panel-expand-note'),
    };

    this.#setupDeclarativeOverlayFallbacks();
    this.#setupResponsiveLegendDefault();
    this.#bindFormEvents();
    this.#bindAuthEvents();
    this.#bindControlEvents();
    this.#bindInstallPrompt();
    this.#bindNetworkStatus();
  }

  #setupResponsiveLegendDefault() {
    const legend = document.querySelector('.legend-card');
    if (legend && window.matchMedia?.('(max-width: 780px)').matches) {
      legend.open = false;
    }
  }

  /**
   * Feature-detects native Invoker Commands, Popover API, and dialog closedby,
   * providing zero-dependency offline-safe fallbacks where native support is missing.
   */
  #setupDeclarativeOverlayFallbacks() {
    const supportsInvoker = 'commandForElement' in HTMLButtonElement.prototype;
    const supportsPopover = 'popover' in HTMLElement.prototype;
    const popover = this.els.historyPopover;
    const accountPopover = this.els.accountPopover;
    const dialog = this.els.directoryDialog;
    const authDialog = this.els.authDialog;

    const syncHistoryAria = (isOpen) => {
      this.els.historyBtn.setAttribute('aria-expanded', String(isOpen));
    };

    const syncAccountAria = (isOpen) => {
      this.els.accountBtn.setAttribute('aria-expanded', String(isOpen));
    };

    if (supportsPopover) {
      popover.addEventListener('toggle', (e) => {
        const isOpen = e.newState === 'open';
        syncHistoryAria(isOpen);
        if (isOpen) this.handlers.onOpenHistory?.();
      });

      accountPopover.addEventListener('toggle', (e) => {
        syncAccountAria(e.newState === 'open');
      });
    }

    if (!supportsInvoker) {
      document.addEventListener('click', (e) => {
        const btn = e.target?.closest?.('button[commandfor]');
        if (!btn) return;
        const target = document.getElementById(btn.getAttribute('commandfor'));
        const command = btn.getAttribute('command');
        if (!target || !command) return;

        if (command === 'toggle-popover') {
          if (supportsPopover) {
            target.togglePopover();
          } else {
            const opened = target.classList.toggle(':popover-open');
            if (target === popover) {
              syncHistoryAria(opened);
              if (opened) this.handlers.onOpenHistory?.();
            } else if (target === accountPopover) {
              syncAccountAria(opened);
            }
          }
        } else if (command === 'hide-popover') {
          if (supportsPopover) {
            target.hidePopover();
          } else {
            target.classList.remove(':popover-open');
            if (target === popover) syncHistoryAria(false);
            if (target === accountPopover) syncAccountAria(false);
          }
        } else if (command === 'show-modal' && typeof target.showModal === 'function') {
          if (!target.open) target.showModal();
          if (target === dialog) {
            this.handlers.onOpenDirectory?.();
          } else if (target === authDialog) {
            this.clearAuthError();
            this.els.authIdentifier.focus();
          }
        } else if (command === 'close' && typeof target.close === 'function') {
          target.close();
        }
      });
    }

    const readDirectoryFilter = () => {
      const checked = this.els.relationFilterGroup.querySelector('input[name="relation-filter"]:checked');
      return {
        query: this.els.directoryFilter.value,
        relation: checked ? checked.value : 'all',
      };
    };

    const syncRelationFallbackClass = () => {
      if (CSS.supports?.('selector(:has(*))')) return;
      this.els.relationFilterGroup.querySelectorAll('.relation-pill').forEach((pill) => {
        const radio = pill.querySelector('input[type="radio"]');
        pill.classList.toggle('is-checked', Boolean(radio?.checked));
      });
    };

    // Ensure directory table populates whenever the modal dialog opens natively too
    this.els.directoryBtn.addEventListener('click', () => {
      this.els.directoryFilter.value = '';
      const allRadio = this.els.relationFilterGroup.querySelector('input[value="all"]');
      if (allRadio) allRadio.checked = true;
      syncRelationFallbackClass();
      this.handlers.onOpenDirectory?.({ query: '', relation: 'all' });
    });

    let filterTimer = null;
    this.els.directoryFilter.addEventListener('input', () => {
      clearTimeout(filterTimer);
      filterTimer = setTimeout(() => {
        this.handlers.onFilterDirectory?.(readDirectoryFilter());
      }, 120);
    });

    this.els.relationFilterGroup.addEventListener('change', () => {
      syncRelationFallbackClass();
      this.handlers.onFilterDirectory?.(readDirectoryFilter());
    });

    this.els.directoryMoreBtn.addEventListener('click', () => {
      this.#appendDirectoryRows(GRAPH_LIMITS.DIRECTORY_PAGE_ROWS);
    });

    if ('IntersectionObserver' in window) {
      this.directoryObserver = new IntersectionObserver(
        (entries) => {
          if (
            entries.some((e) => e.isIntersecting) &&
            this.directoryRenderedCount < this.directoryFiltered.length
          ) {
            this.#appendDirectoryRows(GRAPH_LIMITS.DIRECTORY_PAGE_ROWS);
          }
        },
        { root: this.els.directoryBody, rootMargin: '180px' },
      );
      this.directoryObserver.observe(this.els.directoryFooter);
    }

    // Light-dismiss fallback for browsers without native dialog closedby="any"
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      for (const dlg of [dialog, authDialog]) {
        dlg.addEventListener('click', (e) => {
          if (e.target === dlg) {
            dlg.close();
          }
        });
      }
    }

    // Light-dismiss fallback for browsers without native Popover API
    if (!supportsPopover) {
      document.addEventListener('click', (e) => {
        if (
          popover.classList.contains(':popover-open') &&
          !popover.contains(e.target) &&
          !this.els.historyBtn.contains(e.target)
        ) {
          popover.classList.remove(':popover-open');
          syncHistoryAria(false);
        }
        if (
          accountPopover.classList.contains(':popover-open') &&
          !accountPopover.contains(e.target) &&
          !this.els.accountBtn.contains(e.target)
        ) {
          accountPopover.classList.remove(':popover-open');
          syncAccountAria(false);
        }
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          if (popover.classList.contains(':popover-open')) {
            popover.classList.remove(':popover-open');
            syncHistoryAria(false);
          }
          if (accountPopover.classList.contains(':popover-open')) {
            accountPopover.classList.remove(':popover-open');
            syncAccountAria(false);
          }
        }
      });
    }
  }

  hideHistoryPopover() {
    const popover = this.els.historyPopover;
    if ('popover' in HTMLElement.prototype) {
      if (popover.matches(':popover-open')) {
        popover.hidePopover();
      }
    } else {
      popover.classList.remove(':popover-open');
      this.els.historyBtn.setAttribute('aria-expanded', 'false');
    }
  }

  hideAccountPopover() {
    const popover = this.els.accountPopover;
    if ('popover' in HTMLElement.prototype) {
      if (popover.matches(':popover-open')) {
        popover.hidePopover();
      }
    } else {
      popover.classList.remove(':popover-open');
      this.els.accountBtn.setAttribute('aria-expanded', 'false');
    }
  }

  closeAuthDialog() {
    if (this.els.authDialog.open) {
      this.els.authDialog.close();
    }
    this.#resetAuthForm();
  }

  openAuthDialog({ error = '' } = {}) {
    this.#resetAuthForm();
    if (!this.els.authDialog.open && typeof this.els.authDialog.showModal === 'function') {
      this.els.authDialog.showModal();
    }
    if (error) {
      this.showAuthError(error);
    } else {
      this.clearAuthError();
    }
    this.els.authIdentifier.focus();
  }

  #resetAuthForm() {
    const savedIdentifier = this.els.authIdentifier.value;
    this.els.authForm.reset();
    this.els.authIdentifier.value = savedIdentifier;
  }

  #bindFormEvents() {
    const { form, input } = this.els;

    // Clear errors immediately when user starts correcting input
    input.addEventListener('input', () => {
      input.setCustomValidity('');
      this.clearFeedback();
    });

    // Validate on blur (contextual validation per forms guidance)
    input.addEventListener('blur', () => {
      const val = normalizeHandle(input.value);
      if (val && !isValidHandleOrDid(val)) {
        this.showFeedback('Enter a full handle like splitti.online or a did:plc:… identifier.');
      }
    });

    input.addEventListener('invalid', () => {
      if (input.validity.valueMissing) {
        input.setCustomValidity('Please enter a Bluesky / ATProto handle (e.g. splitti.online).');
      } else {
        input.setCustomValidity('Enter a valid domain handle (like splitti.online) or DID.');
      }
      this.showFeedback(input.validationMessage);
    });

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const raw = input.value;
      const normalized = normalizeHandle(raw);

      if (!normalized || !isValidHandleOrDid(normalized)) {
        input.setCustomValidity('Enter a valid handle like splitti.online or a DID.');
        this.showFeedback('Enter a valid handle like splitti.online or a DID.');
        input.focus();
        return;
      }

      input.setCustomValidity('');
      this.clearFeedback();
      input.value = normalized;
      this.handlers.onSearch?.(normalized);
    });

    // Quick-launch sample buttons on welcome overlay
    document.querySelectorAll('.btn-launch-sample').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sample = btn.getAttribute('data-sample-handle');
        if (sample) {
          this.setInputValue(sample);
          this.handlers.onSearch?.(sample);
        }
      });
    });
  }

  #bindAuthEvents() {
    const {
      authBtn,
      authDialog,
      authForm,
      authIdentifier,
      authBskyBtn,
      accountAvatar,
      accountPopoverAvatar,
      myGalaxyBtn,
      signoutBtn,
      followBtn,
    } = this.els;

    for (const img of [accountAvatar, accountPopoverAvatar]) {
      img.addEventListener('error', () => {
        if (!img.src.endsWith('icons/icon.svg')) {
          img.src = './icons/icon.svg';
        }
      });
    }

    authBtn.addEventListener('click', () => {
      this.clearAuthError();
      this.#resetAuthForm();
    });

    authDialog.addEventListener('close', () => {
      this.#resetAuthForm();
      this.clearAuthError();
    });

    authIdentifier.addEventListener('input', () => this.clearAuthError());

    authForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const identifier = authIdentifier.value.trim();

      if (!identifier) {
        this.showAuthError('Enter your Bluesky / ATProto handle (e.g. splitti.online) or PDS URL.');
        authIdentifier.focus();
        return;
      }

      this.clearAuthError();
      this.handlers.onSignIn?.({ identifier });
    });

    authBskyBtn.addEventListener('click', () => {
      this.clearAuthError();
      this.handlers.onSignIn?.({ identifier: 'https://bsky.social' });
    });

    myGalaxyBtn.addEventListener('click', () => {
      this.hideAccountPopover();
      this.handlers.onOpenMyGalaxy?.();
    });

    signoutBtn.addEventListener('click', () => {
      this.hideAccountPopover();
      this.handlers.onSignOut?.();
    });

    followBtn.addEventListener('click', () => {
      if (this.currentSelectedDid) {
        this.handlers.onToggleFollow?.(this.currentSelectedDid);
      }
    });
  }

  renderAuthState(session) {
    const signedIn = Boolean(session?.did);
    this.els.authBtn.hidden = signedIn;
    this.els.accountBtn.hidden = !signedIn;

    if (!signedIn) {
      this.hideAccountPopover();
      return;
    }

    const avatarSrc = session.avatar || './icons/icon.svg';
    const handleLabel = `@${session.handle}`;
    this.els.accountAvatar.src = avatarSrc;
    this.els.accountPopoverAvatar.src = avatarSrc;
    this.els.accountHandle.textContent = handleLabel;
    this.els.accountBtn.title = `Signed in as ${handleLabel}`;
    this.els.accountPopoverName.textContent = session.displayName || session.handle;
    this.els.accountPopoverHandle.textContent = handleLabel;

    let pdsHost = session.pdsUrl || 'bsky.social';
    try {
      pdsHost = new URL(session.pdsUrl).host;
    } catch {
      // Keep raw string
    }
    this.els.accountPopoverPds.textContent = `PDS: ${pdsHost}`;
  }

  setAuthSubmitting(busy) {
    this.els.authSubmitBtn.disabled = busy;
    this.els.authBskyBtn.disabled = busy;
    this.els.authSubmitBtn.setAttribute('aria-busy', String(busy));
    this.els.authSubmitBtn.textContent = busy ? 'Redirecting to server…' : 'Continue with ATProto';
  }

  showAuthError(msg) {
    this.els.authError.textContent = msg;
    this.els.authError.hidden = false;
  }

  clearAuthError() {
    this.els.authError.textContent = '';
    this.els.authError.hidden = true;
  }

  #bindControlEvents() {
    this.els.zoomInBtn.addEventListener('click', () => this.handlers.onZoomIn?.());
    this.els.zoomOutBtn.addEventListener('click', () => this.handlers.onZoomOut?.());
    this.els.resetViewBtn.addEventListener('click', () => this.handlers.onResetView?.());
    this.els.toggleMotionBtn.addEventListener('click', () => this.handlers.onToggleMotion?.());
    this.els.closePanelBtn.addEventListener('click', () => this.closePanel());

    this.els.panelAvatar.addEventListener('error', () => {
      if (!this.els.panelAvatar.src.endsWith('icons/icon.svg')) {
        this.els.panelAvatar.src = './icons/icon.svg';
      }
    });

    this.els.copyDidBtn.addEventListener('click', async () => {
      const did = this.els.panelDid.textContent;
      if (!did) return;
      try {
        await navigator.clipboard.writeText(did);
        this.els.copyDidBtn.textContent = 'Copied!';
        setTimeout(() => {
          this.els.copyDidBtn.textContent = 'Copy';
        }, 1600);
      } catch {
        this.els.copyDidBtn.textContent = 'Select text';
        setTimeout(() => {
          this.els.copyDidBtn.textContent = 'Copy';
        }, 1600);
      }
    });

    this.els.extendBtn.addEventListener('click', () => {
      if (this.currentSelectedDid) {
        this.handlers.onExtendFollowers?.(this.currentSelectedDid);
      }
    });

    this.els.recenterRootBtn.addEventListener('click', () => {
      if (this.currentSelectedDid) {
        this.handlers.onRecenterRoot?.(this.currentSelectedDid);
      }
    });
  }

  #bindInstallPrompt() {
    const isStandalone =
      window.matchMedia?.('(display-mode: standalone)').matches ||
      window.navigator.standalone === true;

    if (!isStandalone) {
      // Show subtle hint inside Saved popover for Safari / browsers without beforeinstallprompt
      this.els.iosInstallHint.hidden = false;
    }

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.deferredInstallPrompt = e;
      this.els.installBtn.hidden = false;
      this.els.iosInstallHint.hidden = true;
    });

    this.els.installBtn.addEventListener('click', async () => {
      if (!this.deferredInstallPrompt) return;
      this.deferredInstallPrompt.prompt();
      try {
        const choice = await this.deferredInstallPrompt.userChoice;
        if (choice.outcome === 'accepted') {
          this.els.installBtn.hidden = true;
        }
      } catch {
        // Ignore cancelled prompt
      }
      this.deferredInstallPrompt = null;
    });

    window.addEventListener('appinstalled', () => {
      this.els.installBtn.hidden = true;
      this.els.iosInstallHint.hidden = true;
      this.deferredInstallPrompt = null;
    });
  }

  #bindNetworkStatus() {
    const update = () => {
      const online = navigator.onLine;
      this.els.networkBadge.classList.toggle('status-pill-online', online);
      this.els.networkBadge.classList.toggle('status-pill-offline', !online);
      this.els.networkBadgeText.textContent = online ? 'Online' : 'Offline';
      this.handlers.onNetworkChange?.(online);
    };
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    update();
  }

  setInputValue(val) {
    this.els.input.value = val;
    this.clearFeedback();
  }

  showFeedback(msg) {
    this.els.feedback.textContent = msg;
    this.els.feedback.hidden = false;
  }

  clearFeedback() {
    this.els.feedback.textContent = '';
    this.els.feedback.hidden = true;
  }

  setSearching(isSearching) {
    this.els.exploreBtn.disabled = isSearching;
    this.els.exploreBtn.setAttribute('aria-busy', String(isSearching));
  }

  setWelcomeVisible(visible) {
    this.els.welcomeOverlay.hidden = !visible;
  }

  showProgress(text) {
    this.els.progressText.textContent = text;
    this.els.progressToast.hidden = false;
    this.els.zoomHint.hidden = true;
  }

  hideProgress() {
    this.els.progressToast.hidden = true;
  }

  setZoomHintVisible(visible) {
    this.els.zoomHint.hidden = !visible || !this.els.progressToast.hidden;
  }

  updateMotionButton(paused) {
    this.els.toggleMotionBtn.setAttribute('aria-pressed', String(paused));
    this.els.toggleMotionBtn.setAttribute('aria-label', paused ? 'Resume orbital motion' : 'Pause orbital motion');
    this.els.iconPause.hidden = paused;
    this.els.iconPlay.hidden = !paused;
  }

  updateGraphStats(summary) {
    const total = summary.totalAccounts ?? summary.totalFollowers;
    const hasClusters = summary.totalClusters > 0;
    this.els.legendClusterItem.hidden = !hasClusters;

    const parts = [];
    if (hasClusters) {
      parts.push(`${formatCompactNumber(total)} accounts`);
      if (summary.unpackedClusters > 0) {
        parts.push(`${Math.max(0, summary.materializedStars - 1)} unpacked`);
      } else {
        parts.push(`${summary.totalClusters} clusters`);
      }
    } else {
      const starCount = summary.materializedStars;
      parts.push(`${starCount} ${starCount === 1 ? 'star' : 'stars'}`);
    }

    if (summary.mutualCount > 0) {
      parts.push(`${summary.mutualCount} mutual`);
    }

    this.els.graphCounts.textContent = parts.join(' · ');
    this.els.directoryBtn.disabled = summary.loadedFollowers === 0 && summary.materializedStars === 0;
    this.setZoomHintVisible(hasClusters && summary.unpackedClusters === 0);
  }

  updateHoverTooltip(node, screenX, screenY) {
    const tip = this.els.tooltip;
    if (!node) {
      tip.hidden = true;
      return;
    }

    tip.textContent = '';

    if (node.isCluster) {
      const prefix = node.clusterKind === 'mutual'
        ? '★ '
        : node.clusterKind === 'following'
          ? '↗ '
          : node.clusterKind === 'follower'
            ? '↙ '
            : '';
      const nameEl = document.createElement('span');
      nameEl.className = 'tooltip-name';
      nameEl.textContent = `${prefix}${node.label}`;

      const metaEl = document.createElement('span');
      metaEl.className = 'tooltip-meta';
      const unit = node.clusterKind === 'following' ? 'following' : node.clusterKind === 'mutual' ? 'mutuals' : 'followers';
      metaEl.textContent = node.clusterKind === 'uncharted'
        ? `+${formatCompactNumber(node.totalCount)} uncharted · Zoom in or click to load`
        : `${node.totalCount} ${unit} · Zoom in or click to unpack`;

      tip.append(nameEl, metaEl);
    } else {
      const status = STATUS_META[node.status] || STATUS_META.unknown;
      const rel = getRelationKind(node);
      const nameEl = document.createElement('span');
      nameEl.className = 'tooltip-name';
      nameEl.textContent = node.displayName || `@${node.handle}`;

      const metaEl = document.createElement('span');
      metaEl.className = 'tooltip-meta';
      const parts = [`@${node.handle}`, `${status.symbol} ${status.label}`];
      if (node.sharedConnections > 0 && !node.isRoot) {
        parts.push(`∞ ${node.sharedConnections} shared`);
      }
      if (rel === 'mutual') parts.push('★ Mutual');
      else if (rel === 'following') parts.push('↗ Following');
      else if (rel === 'follower') parts.push('↙ Follower');
      metaEl.textContent = parts.join(' · ');

      tip.append(nameEl, metaEl);
    }

    tip.hidden = false;

    const maxX = Math.max(12, (tip.parentElement?.clientWidth || window.innerWidth) - 250);
    const tx = Math.min(maxX, Math.max(12, screenX + 16));
    const ty = Math.max(12, screenY - 46);
    tip.style.transform = `translate3d(${Math.round(tx)}px, ${Math.round(ty)}px, 0)`;
  }

  isPanelOpen() {
    return !this.els.panel.hidden;
  }

  closePanel() {
    this.currentSelectedDid = null;
    this.els.panel.hidden = true;
    this.handlers.onClosePanel?.();
  }

  renderControlPanel(
    node,
    rootNode,
    {
      isExpanding = false,
      offlineNote = '',
      sharedHandles = [],
      viewerSession = null,
      viewerFollowState = null,
      followBusy = false,
      followError = '',
    } = {},
  ) {
    if (!node) {
      this.closePanel();
      return;
    }

    this.currentSelectedDid = node.did;
    this.els.panel.hidden = false;

    const status = STATUS_META[node.status] || STATUS_META.unknown;
    const rel = getRelationKind(node);

    this.els.panelKicker.textContent = rel === 'root'
      ? 'Central Star Telemetry'
      : rel === 'mutual'
        ? 'Mutual Star Telemetry'
        : rel === 'following'
          ? 'Following Star Telemetry'
          : 'Follower Star Telemetry';
    this.els.panelAvatarFrame.classList.toggle('is-mutual', rel === 'mutual');
    this.els.panelAvatarFrame.classList.toggle('is-following', rel === 'following');
    this.els.panelAvatar.src = node.avatar || './icons/icon.svg';
    this.els.panelAvatar.alt = `${node.displayName || node.handle}'s avatar`;

    this.els.panelStatusBadge.dataset.status = status.key;
    this.els.panelStatusBadge.textContent = status.symbol;

    this.els.panelName.textContent = node.displayName || node.handle;
    this.els.panelHandleLink.textContent = node.handle === 'handle.invalid' ? node.did : `@${node.handle}`;
    this.els.panelHandleLink.href = bskyProfileUrl(node.handle, node.did);

    // Status + relationship chips (icon + label, never color alone)
    this.els.panelBadges.textContent = '';

    const statusChip = document.createElement('span');
    statusChip.className = `info-chip info-chip-${status.key}`;
    statusChip.textContent = `${status.symbol} ${status.label}`;
    this.els.panelBadges.append(statusChip);

    if (rel === 'root') {
      const rootChip = document.createElement('span');
      rootChip.className = 'info-chip info-chip-root';
      rootChip.textContent = '☀ Origin Star';
      this.els.panelBadges.append(rootChip);
    } else if (rel === 'mutual') {
      const mutualChip = document.createElement('span');
      mutualChip.className = 'info-chip info-chip-mutual';
      mutualChip.textContent = rootNode
        ? `★ Mutual with @${rootNode.handle}`
        : '★ Mutual follow';
      this.els.panelBadges.append(mutualChip);
    } else if (rel === 'following') {
      const followingChip = document.createElement('span');
      followingChip.className = 'info-chip info-chip-following';
      followingChip.textContent = rootNode
        ? `↗ Followed by @${rootNode.handle}`
        : '↗ Following';
      this.els.panelBadges.append(followingChip);
    } else if (node.followsRoot) {
      const followerChip = document.createElement('span');
      followerChip.className = 'info-chip info-chip-follower';
      followerChip.textContent = rootNode
        ? `↙ Follows @${rootNode.handle}`
        : '↙ Follower';
      this.els.panelBadges.append(followerChip);
    }

    if (
      viewerSession &&
      node.did !== viewerSession.did &&
      viewerSession.did !== rootNode?.did &&
      viewerFollowState?.known &&
      viewerFollowState.following
    ) {
      const viewerChip = document.createElement('span');
      viewerChip.className = 'info-chip info-chip-viewer-following';
      viewerChip.textContent = '✓ You follow';
      this.els.panelBadges.append(viewerChip);
    }

    // Bio (safely linkified via pure DOM nodes)
    if (node.bio) {
      renderRichText(this.els.panelBio, node.bio);
      this.els.panelBio.hidden = false;
    } else {
      this.els.panelBio.textContent = 'No cosmic bio set yet.';
      this.els.panelBio.hidden = false;
    }

    // Counts
    this.els.statFollowers.textContent = formatCompactNumber(node.followersCount);
    this.els.statFollows.textContent = formatCompactNumber(node.followsCount);
    this.els.statPosts.textContent = formatCompactNumber(node.postsCount);
    const sharedCount = node.isRoot ? null : (node.sharedConnections || 0);
    this.els.statShared.textContent = node.isRoot ? '—' : formatCompactNumber(sharedCount);

    if (!node.isRoot && sharedHandles.length > 0) {
      const sample = sharedHandles.slice(0, 3).map((h) => `@${h}`).join(', ');
      const extra = sharedCount > 3 ? ` +${sharedCount - 3} more` : '';
      this.els.panelSharedPreview.textContent = `∞ Shared with ${sample}${extra}`;
      this.els.panelSharedPreview.hidden = false;
    } else {
      this.els.panelSharedPreview.hidden = true;
    }

    // DID
    this.els.panelDid.textContent = node.did;
    this.els.copyDidBtn.textContent = 'Copy';

    // Last Post Card
    this.#renderLastPost(node);

    // Action buttons
    this.#renderFollowButton(node, { viewerSession, viewerFollowState, followBusy, followError });

    this.els.recenterRootBtn.hidden = node.isRoot;

    const hasMore = !node.expanded || Boolean(node.followersCursor);
    this.els.extendBtn.disabled = isExpanding || (!hasMore && node.expanded);
    if (isExpanding) {
      this.els.extendBtnLabel.textContent = 'Charting followers…';
    } else if (!node.expanded) {
      this.els.extendBtnLabel.textContent = 'Extend follower orbits';
    } else if (node.followersCursor) {
      this.els.extendBtnLabel.textContent = 'Load more followers';
    } else {
      this.els.extendBtnLabel.textContent = 'All visible followers charted';
    }

    if (offlineNote) {
      this.els.panelExpandNote.textContent = offlineNote;
      this.els.panelExpandNote.hidden = false;
    } else if (node.expanded) {
      const totalStr = typeof node.followersCount === 'number'
        ? ` of ${formatCompactNumber(node.followersCount)}`
        : '';
      this.els.panelExpandNote.textContent = `Charted ${node.loadedFollowerCount}${totalStr} followers around this star.`;
      this.els.panelExpandNote.hidden = false;
    } else {
      this.els.panelExpandNote.hidden = true;
    }
  }

  #renderFollowButton(node, { viewerSession, viewerFollowState, followBusy, followError }) {
    const { followBtn, followBtnIcon, followBtnLabel, panelFollowError } = this.els;
    const canFollow = Boolean(viewerSession?.did && node.did !== viewerSession.did);

    if (!canFollow) {
      followBtn.hidden = true;
      panelFollowError.hidden = true;
      panelFollowError.textContent = '';
      return;
    }

    const handleName = node.handle && node.handle !== 'handle.invalid' ? `@${node.handle}` : node.did;
    followBtn.hidden = false;

    if (followBusy) {
      const unfollowing = Boolean(viewerFollowState?.following);
      followBtn.disabled = true;
      followBtn.setAttribute('aria-busy', 'true');
      followBtn.classList.toggle('is-following', unfollowing);
      followBtnIcon.textContent = '…';
      followBtnLabel.textContent = unfollowing ? 'Unfollowing…' : 'Following…';
      followBtn.setAttribute('aria-label', `${unfollowing ? 'Unfollowing' : 'Following'} ${handleName}`);
    } else if (!navigator.onLine) {
      const following = Boolean(viewerFollowState?.known && viewerFollowState.following);
      followBtn.disabled = true;
      followBtn.setAttribute('aria-busy', 'false');
      followBtn.setAttribute('aria-pressed', String(following));
      followBtn.classList.toggle('is-following', following);
      followBtnIcon.textContent = following ? '✓' : '+';
      followBtnLabel.textContent = following ? 'Following (offline)' : 'Follow (offline)';
      followBtn.setAttribute('aria-label', following ? `Following ${handleName} (offline)` : `Follow ${handleName} (offline)`);
    } else if (!viewerFollowState?.known) {
      if (viewerFollowState?.failed) {
        followBtn.disabled = false;
        followBtn.setAttribute('aria-busy', 'false');
        followBtn.setAttribute('aria-pressed', 'false');
        followBtn.classList.remove('is-following');
        followBtnIcon.textContent = '↻';
        followBtnLabel.textContent = 'Retry follow status';
        followBtn.setAttribute('aria-label', `Retry checking follow status for ${handleName}`);
      } else {
        followBtn.disabled = true;
        followBtn.setAttribute('aria-busy', 'true');
        followBtn.setAttribute('aria-pressed', 'false');
        followBtn.classList.remove('is-following');
        followBtnIcon.textContent = '…';
        followBtnLabel.textContent = 'Checking follow…';
        followBtn.setAttribute('aria-label', `Checking follow status for ${handleName}`);
      }
    } else if (viewerFollowState.following) {
      followBtn.disabled = false;
      followBtn.setAttribute('aria-busy', 'false');
      followBtn.setAttribute('aria-pressed', 'true');
      followBtn.classList.add('is-following');
      followBtnIcon.textContent = '✓';
      followBtnLabel.textContent = 'Unfollow';
      followBtn.setAttribute('aria-label', `Unfollow ${handleName}`);
    } else {
      followBtn.disabled = false;
      followBtn.setAttribute('aria-busy', 'false');
      followBtn.setAttribute('aria-pressed', 'false');
      followBtn.classList.remove('is-following');
      followBtnIcon.textContent = '+';
      followBtnLabel.textContent = 'Follow';
      followBtn.setAttribute('aria-label', `Follow ${handleName}`);
    }

    if (followError) {
      panelFollowError.textContent = followError;
      panelFollowError.hidden = false;
    } else {
      panelFollowError.textContent = '';
      panelFollowError.hidden = true;
    }
  }

  #renderLastPost(node) {
    const { panelPostDate, panelPostMeta, panelPostText, panelPostLink } = this.els;

    if (node.status === 'unknown') {
      panelPostDate.textContent = '';
      panelPostDate.removeAttribute('datetime');
      panelPostMeta.hidden = true;
      panelPostText.textContent = navigator.onLine
        ? 'Scanning latest transmission…'
        : 'Activity not cached for this star while offline.';
      panelPostLink.hidden = true;
      return;
    }

    const post = node.lastPost;
    if (!post) {
      panelPostDate.textContent = 'No posts';
      panelPostDate.removeAttribute('datetime');
      panelPostMeta.hidden = true;
      panelPostText.textContent = 'This star has not broadcasted any public posts yet.';
      panelPostLink.hidden = true;
      return;
    }

    const dateIso = post.isRepost ? (post.activityAt || post.createdAt) : post.createdAt;
    panelPostDate.textContent = dateIso
      ? `${formatRelativeDate(dateIso)} · ${formatShortDate(dateIso)}`
      : '';
    if (dateIso) {
      panelPostDate.setAttribute('datetime', dateIso);
      panelPostDate.title = formatFullDate(dateIso);
    }

    if (post.isRepost) {
      panelPostMeta.textContent = `↻ Reposted from @${post.authorHandle || 'unknown'}`;
      panelPostMeta.hidden = false;
    } else {
      panelPostMeta.hidden = true;
    }

    const displayBody = post.text || (post.hasMedia ? '[Media / embed post]' : '[Empty post]');
    renderRichText(panelPostText, displayBody);

    if (post.url) {
      panelPostLink.href = post.url;
      panelPostLink.hidden = false;
    } else {
      panelPostLink.hidden = true;
    }
  }

  renderSavedGraphs(items) {
    const count = items.length;
    this.els.savedCount.textContent = String(count);
    this.els.savedCount.hidden = count === 0;

    // 1. Saved Constellations Popover List
    this.els.historyList.textContent = '';
    this.els.historyEmpty.hidden = count > 0;

    for (const item of items) {
      const li = document.createElement('li');
      li.className = 'history-item';

      const loadBtn = document.createElement('button');
      loadBtn.type = 'button';
      loadBtn.className = 'history-load-btn';
      loadBtn.addEventListener('click', () => {
        this.hideHistoryPopover();
        this.handlers.onLoadSaved?.(item.id, item.rootHandle);
      });

      const avatar = document.createElement('img');
      avatar.className = 'history-avatar';
      avatar.src = item.rootAvatar || './icons/icon.svg';
      avatar.alt = '';
      avatar.width = 36;
      avatar.height = 36;
      avatar.loading = 'lazy';
      avatar.decoding = 'async';
      avatar.addEventListener('error', () => {
        avatar.src = './icons/icon.svg';
      });

      const info = document.createElement('span');
      info.className = 'history-info';

      const handleEl = document.createElement('span');
      handleEl.className = 'history-handle';
      handleEl.textContent = `@${item.rootHandle}`;

      const metaEl = document.createElement('span');
      metaEl.className = 'history-meta';
      const savedRel = item.savedAt ? formatRelativeDate(new Date(item.savedAt).toISOString()) : '';
      metaEl.textContent = `${item.nodeCount} stars · saved ${savedRel}`;

      info.append(handleEl, metaEl);
      loadBtn.append(avatar, info);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'history-delete-btn';
      delBtn.setAttribute('aria-label', `Remove saved constellation for @${item.rootHandle}`);
      delBtn.textContent = '×';
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.handlers.onDeleteSaved?.(item.id);
      });

      li.append(loadBtn, delBtn);
      this.els.historyList.append(li);
    }

    // 2. Welcome Card quick offline chips
    this.els.welcomeSavedList.textContent = '';
    this.els.welcomeSaved.hidden = count === 0;
    for (const item of items.slice(0, 6)) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'saved-chip-btn';
      btn.textContent = `@${item.rootHandle} (${item.nodeCount})`;
      btn.addEventListener('click', () => {
        this.handlers.onLoadSaved?.(item.id, item.rootHandle);
      });
      li.append(btn);
      this.els.welcomeSavedList.append(li);
    }
  }

  /**
   * Renders the accessible semantic data table alternative inside <dialog> using
   * chunked pagination (80 rows initially + 100-row batches on scroll / button click),
   * keeping dialog open time under ~25 ms even with 2,000+ loaded accounts on mobile.
   */
  renderDirectoryTable(accounts, rootNode, { query: rawQuery = '', relation = 'all' } = {}) {
    const query = (rawQuery || '').trim().toLowerCase();
    const filtered = accounts.filter((a) => {
      const rel = getRelationKind(a);
      if (relation !== 'all' && rel !== relation) return false;
      if (!query) return true;
      return (
        (a.displayName || '').toLowerCase().includes(query) ||
        (a.handle || '').toLowerCase().includes(query) ||
        (a.clusterLabel || '').toLowerCase().includes(query)
      );
    });

    const isFiltered = Boolean(query) || relation !== 'all';
    this.els.directorySubtitle.textContent = rootNode
      ? isFiltered
        ? `Showing ${filtered.length} of ${accounts.length} accounts for @${rootNode.handle} · Ordered by shared connections, then activity.`
        : `Constellation for @${rootNode.handle} (${accounts.length} accounts) · Ordered by shared connections, then activity.`
      : `${filtered.length} loaded accounts.`;

    this.directoryFiltered = filtered;
    this.directoryRenderedCount = 0;
    this.els.directoryTbody.textContent = '';
    this.els.directoryBody.scrollTop = 0;

    this.#appendDirectoryRows(GRAPH_LIMITS.DIRECTORY_INITIAL_ROWS);
  }

  #appendDirectoryRows(batchSize) {
    const total = this.directoryFiltered.length;
    if (this.directoryRenderedCount >= total) {
      this.els.directoryFooter.hidden = true;
      return;
    }

    const start = this.directoryRenderedCount;
    const end = Math.min(total, start + batchSize);
    const fragment = document.createDocumentFragment();

    for (let i = start; i < end; i += 1) {
      const node = this.directoryFiltered[i];
      const status = STATUS_META[node.status] || STATUS_META.unknown;
      const rel = getRelationKind(node);

      const tr = document.createElement('tr');

      const tdAcc = document.createElement('td');
      const accWrap = document.createElement('div');
      accWrap.className = 'table-account-cell';
      const strong = document.createElement('strong');
      strong.textContent = node.displayName || node.handle;
      const handleSpan = document.createElement('span');
      handleSpan.className = 'table-handle';
      const displayHandle = node.handle === 'handle.invalid' ? node.did : `@${node.handle}`;
      handleSpan.textContent = node.inCollapsedCluster && node.clusterLabel
        ? `${displayHandle} · ${node.clusterLabel}`
        : displayHandle;

      const relLabel = rel === 'root'
        ? '☀ Origin'
        : rel === 'mutual'
          ? '★ Mutual'
          : rel === 'following'
            ? '↗ Following'
            : '↙ Follower';
      const statusLabel = node.status === 'unknown' && node.inCollapsedCluster
        ? '◉ Clustered'
        : `${status.symbol} ${status.label}`;
      const mobileMeta = document.createElement('span');
      mobileMeta.className = 'table-mobile-meta';
      const postDateShort = node.lastPost?.url
        ? formatShortDate(node.lastPost.isRepost ? (node.lastPost.activityAt || node.lastPost.createdAt) : node.lastPost.createdAt)
        : '';
      mobileMeta.textContent = postDateShort
        ? `${relLabel} · ${statusLabel} · ${postDateShort}`
        : `${relLabel} · ${statusLabel}`;

      accWrap.append(strong, handleSpan, mobileMeta);
      tdAcc.append(accWrap);

      const tdShared = document.createElement('td');
      if (node.isRoot) {
        const span = document.createElement('span');
        span.className = 'shared-badge-zero';
        span.textContent = '—';
        tdShared.append(span);
      } else if ((node.sharedConnections || 0) > 0) {
        const badge = document.createElement('span');
        badge.className = 'shared-badge';
        badge.textContent = `∞ ${node.sharedConnections}`;
        tdShared.append(badge);
      } else {
        const span = document.createElement('span');
        span.className = 'shared-badge-zero';
        span.textContent = '0';
        tdShared.append(span);
      }

      const tdStatus = document.createElement('td');
      const statusPill = document.createElement('span');
      statusPill.className = `info-chip info-chip-${status.key}`;
      statusPill.textContent = node.status === 'unknown' && node.inCollapsedCluster
        ? '◉ Clustered'
        : `${status.symbol} ${status.label}`;
      tdStatus.append(statusPill);

      const tdRel = document.createElement('td');
      tdRel.textContent = rel === 'root'
        ? '☀ Origin'
        : rel === 'mutual'
          ? '★ Mutual'
          : rel === 'following'
            ? '↗ Following'
            : '↙ Follower';

      const tdPost = document.createElement('td');
      if (node.lastPost?.url) {
        const link = document.createElement('a');
        link.href = node.lastPost.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.className = 'post-link';
        const dateIso = node.lastPost.isRepost
          ? (node.lastPost.activityAt || node.lastPost.createdAt)
          : node.lastPost.createdAt;
        link.textContent = formatShortDate(dateIso);
        tdPost.append(link);
      } else {
        tdPost.textContent = node.inCollapsedCluster && node.status === 'unknown'
          ? 'Zoom to load'
          : node.status === 'unknown'
            ? 'Scanning…'
            : '—';
      }

      const tdAction = document.createElement('td');
      const inspectBtn = document.createElement('button');
      inspectBtn.type = 'button';
      inspectBtn.className = 'btn-mini';
      inspectBtn.append(document.createTextNode('Inspect'));
      const hiddenHandle = document.createElement('span');
      hiddenHandle.className = 'visually-hidden';
      hiddenHandle.textContent = ` ${displayHandle}`;
      inspectBtn.append(hiddenHandle);
      inspectBtn.addEventListener('click', () => {
        this.els.directoryDialog.close();
        this.handlers.onInspectFromTable?.(node.did);
      });
      tdAction.append(inspectBtn);

      tr.append(tdAcc, tdShared, tdStatus, tdRel, tdPost, tdAction);
      fragment.append(tr);
    }

    this.els.directoryTbody.append(fragment);
    this.directoryRenderedCount = end;

    const remaining = total - end;
    if (remaining > 0) {
      this.els.directoryPageStatus.textContent = `Showing ${end} of ${total} accounts`;
      const nextStep = Math.min(GRAPH_LIMITS.DIRECTORY_PAGE_ROWS, remaining);
      this.els.directoryMoreBtn.textContent = `Show next ${nextStep}`;
      this.els.directoryFooter.hidden = false;
    } else {
      this.els.directoryFooter.hidden = true;
    }
  }
}
