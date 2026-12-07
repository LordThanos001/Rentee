/**
 * Live Reload and Development Tools
 * Handles hot reloading, error overlays, and log collection for development
 * This is system file critical for development, do NOT modify it.
 */

// =============================================================================
// LOG COLLECTION MODULE
// =============================================================================

const LogCollector = {
  // Configuration
  BATCH_INTERVAL: 3000,

  // State
  originalConsoleMethods: {},
  logBatch: [],
  capturedLogs: [],
  serverLogs: [],
  batchTimer: null,
  isOverridden: false,

  // Initialize log collection
  init() {
    this.overrideConsoleMethods();
    this.setupGlobalErrorHandlers();
    this.setupPageUnloadHandler();
    this.exposeGlobalMethods();
    this.setupMessageListener();
    this.setupServerLogListener();
  },

  setupMessageListener() {
    window.addEventListener('message', (event) => {
      if (event.data.type === 'agent-get-logs-request') {
        const logs = this.getCapturedLogs();
        const parentWindow = event.source;
        parentWindow.postMessage(
          {
            type: 'agent-logs-response',
            logs: JSON.stringify(logs),
            serverStatus: HotReload.getServerStatus(),
          },
          event.origin || '*',
        );
      }
    });
  },

  // Setup global error handlers to catch unhandled errors
  setupGlobalErrorHandlers() {
    window.addEventListener('error', (event) => {
      const errorInfo = {
        level: 'error',
        message: `Uncaught Error: ${event.error?.message || event.message}\n${
          event.error?.stack || ''
        }`,
        timestamp: Date.now(),
      };
      this.addLogToBatch(errorInfo);
      this.capturedLogs.push(errorInfo);
    });

    // Catch unhandled promise rejections
    window.addEventListener('unhandledrejection', (event) => {
      const errorInfo = {
        level: 'error',
        message: `Unhandled Promise Rejection: ${
          event.reason?.message || event.reason
        }\n${event.reason?.stack || ''}`,
        timestamp: Date.now(),
      };
      this.addLogToBatch(errorInfo);
      this.capturedLogs.push(errorInfo);
    });
  },

  setupServerLogListener() {
    const serverLogSource = createResilientEventSource('/__agentplace/dev/build', {
      name: 'server-logs',
      maxDelayMs: 30000,
    });

    serverLogSource.addEventListener('logs', (e) => {
      const data = JSON.parse(e.data);
      const logs = data.logs || [];

      if (logs.length > 0) {
        this.serverLogs.push(...logs);
      }
      if (this.serverLogs.length >= 1000) {
        this.serverLogs = this.serverLogs.slice(this.serverLogs.length - 1000);
      }
    });
  },

  // Format a single value using sprintf-js if available, fallback to custom logic
  formatValue(value) {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';

    if (value instanceof Error) {
      return `${value.name}: ${value.message}\n${value.stack || ''}`;
    }

    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (typeof value === 'function') return `[Function: ${value.name || 'anonymous'}]`;

    // Use sprintf-js if available (loaded as static script)
    if (typeof window.sprintf !== 'undefined') {
      try {
        return window.sprintf.sprintf('%j', value);
      } catch {
        return '[Object]';
      }
    }

    // Fallback to JSON.stringify
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return '[Object]';
    }
  },

  formatConsoleArgs(args) {
    if (args.length === 0) return '';

    const first = args[0];

    if (args.length === 1) {
      return this.formatValue(first);
    }

    // Check if first argument is a template string and sprintf is available
    if (
      typeof first === 'string' &&
      /%[sdifjoO%]/.test(first) &&
      typeof window.sprintf !== 'undefined'
    ) {
      try {
        return window.sprintf.vsprintf(first, args.slice(1));
      } catch (error) {
        return args.map((arg) => this.formatValue(arg)).join(' ');
      }
    }

    return args.map((arg) => this.formatValue(arg)).join(' ');
  },

  overrideConsoleMethods() {
    if (this.isOverridden) return;

    const logLevels = ['log', 'warn', 'error', 'info', 'debug'];

    logLevels.forEach((level) => {
      this.originalConsoleMethods[level] = console[level];
      console[level] = (...args) => {
        const formattedMessage = this.formatConsoleArgs(args);

        const logEntry = {
          level,
          message: formattedMessage,
          timestamp: Date.now(),
        };

        // Add to both batch (for backend) and captured logs (for iframe communication)
        this.addLogToBatch(logEntry);
        this.capturedLogs.push(logEntry);

        this.originalConsoleMethods[level]?.apply(console, args);
      };
    });

    this.isOverridden = true;
  },

  // Restore original console methods
  restoreConsoleMethods() {
    if (!this.isOverridden) return;

    const logLevels = ['log', 'warn', 'error', 'info', 'debug'];
    logLevels.forEach((level) => {
      if (this.originalConsoleMethods[level]) {
        console[level] = this.originalConsoleMethods[level];
        delete this.originalConsoleMethods[level];
      }
    });

    this.isOverridden = false;
  },

  // Get captured logs (for iframe communication)
  getCapturedLogs() {
    return [
      ...this.capturedLogs.map((log) => ({ ...log, source: 'client' })),
      ...this.serverLogs.map((log) => ({ ...log, source: 'server' })),
    ];
  },

  // Clear captured logs
  clearCapturedLogs() {
    this.capturedLogs = [];
  },

  // Add log to batch and schedule sending
  addLogToBatch(log) {
    this.logBatch.push(log);

    if (this.batchTimer === null) {
      this.batchTimer = setTimeout(() => {
        this.sendLogBatch();
      }, this.BATCH_INTERVAL);
    }
  },

  // Send batched logs to backend
  sendLogBatch() {
    if (this.logBatch.length === 0) {
      this.batchTimer = null;
      return;
    }

    const logsToSend = [...this.logBatch];
    this.logBatch = [];
    this.batchTimer = null;

    fetch('/__agentplace/dev/logs', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'log-batch',
        logs: logsToSend,
      }),
    }).catch((err) => {
      this.originalConsoleMethods.error?.('Failed to send log batch to backend:', err);
      this.logBatch.unshift(...logsToSend);
    });
  },

  // Handle page unload to send remaining logs
  setupPageUnloadHandler() {
    window.addEventListener('beforeunload', () => {
      if (this.logBatch.length > 0) {
        const data = JSON.stringify({
          type: 'log-batch',
          logs: this.logBatch,
        });

        if (navigator.sendBeacon) {
          navigator.sendBeacon('/__agentplace/dev/logs', data);
        } else {
          this.sendLogBatch();
        }
      }
    });
  },

  // Expose global methods
  exposeGlobalMethods() {
    window.flushLogs = () => {
      if (this.batchTimer) {
        clearTimeout(this.batchTimer);
        this.batchTimer = null;
      }
      this.sendLogBatch();
    };

    window.LogCollectorAPI = {
      getCapturedLogs: () => this.getCapturedLogs(),
      clearCapturedLogs: () => this.clearCapturedLogs(),
      isOverridden: () => this.isOverridden,
      override: () => this.overrideConsoleMethods(),
      restore: () => this.restoreConsoleMethods(),
    };
  },
};

// =============================================================================
// HOT RELOAD MODULE
// =============================================================================

const HotReload = {
  // State
  changeSource: null,
  buildResultSource: null,
  removeErrorOverlay: null,
  updateStatus: null,
  buildErrors: { client: [], server: [] },
  updatePhase: null,
  phaseTimer: null,
  phaseExpired: false,
  disconnected: false,
  currentServerStatus: 'unknown',
  reloadPending: false,
  reloadTimer: null,
  reloadDeadline: null,
  navigating: false,

  // Initialize hot reload functionality
  init() {
    this.setupBuildResultListener();
    this.setupServerStatusListener();
  },

  // Setup build result listener
  setupBuildResultListener() {
    this.buildResultSource = createResilientEventSource('/__agentplace/dev/build', {
      name: 'build-results',
      maxDelayMs: 30000,
    });

    this.buildResultSource.addEventListener('build-result', (e) => {
      this.handleBuildResult(JSON.parse(e?.data ?? '{}'));
    });
    this.buildResultSource.addEventListener('error', () => {
      this.disconnected = true;
      this.cancelReloadTimer();
      this.clearUpdateStatus();
    });
  },

  handleBuildResult(result) {
    if (result.source !== 'client' && result.source !== 'server') return;
    this.buildErrors[result.source] = result.errors ?? [];
    const errors = Object.values(this.buildErrors).flat();
    if (errors.length) {
      this.cancelReloadTimer();
      this.clearUpdatePhase();
      this.clearUpdateStatus();
      this.showErrorOverlay(errors);
      return;
    }
    if (this.removeErrorOverlay) {
      this.removeErrorOverlay();
      this.removeErrorOverlay = null;
    }
    if (result.source === 'server') {
      this.serverLogs = [];
      this.handleServerStatusChange(this.currentServerStatus, this.currentServerStatus);
    } else {
      this.requestReload();
    }
  },

  // Setup server status listener
  setupServerStatusListener() {
    if (!this.buildResultSource) {
      console.warn('[HotReload] Build result source not available for server status');
      return;
    }

    this.buildResultSource.addEventListener('serverStatus', (e) => {
      try {
        const data = JSON.parse(e?.data ?? '{}');
        const { status, timestamp, type } = data;

        if (status) {
          const previousStatus = this.currentServerStatus;
          this.currentServerStatus = status;

          console.log(`🔌 Server status: ${previousStatus} -> ${status}`, {
            timestamp,
            type: type || 'update',
          });

          this.disconnected = false;
          this.handleServerStatusChange(status, previousStatus);
        }
      } catch (error) {
        console.error('[HotReload] Error parsing server status:', error);
      }
    });
  },

  handleServerStatusChange(newStatus, previousStatus) {
    if (newStatus !== 'started') this.cancelReloadTimer();
    if (newStatus === 'build_in_progress' || newStatus === 'starting') {
      this.beginUpdatePhase(newStatus);
      return;
    }
    if (newStatus === 'stopped' && this.updatePhase === 'build_in_progress') {
      this.showUpdateStatus(this.phaseExpired ? 'delayed' : this.updatePhase);
      return;
    }
    this.clearUpdatePhase();
    if (newStatus === 'started') {
      this.clearUpdateStatus();
      if (previousStatus !== 'unknown' && previousStatus !== 'started') {
        this.requestReload();
      } else {
        this.scheduleReload();
      }
    } else if (newStatus === 'crashed') {
      this.showUpdateStatus('crashed');
    } else if (newStatus === 'stopped') {
      this.showUpdateStatus('unavailable');
    }
  },

  hasBuildErrors() {
    return Object.values(this.buildErrors).some((errors) => errors.length > 0);
  },

  beginUpdatePhase(phase) {
    if (this.updatePhase !== phase) {
      this.clearUpdatePhase();
      this.updatePhase = phase;
      // Bound the progress claim even if the completion event cannot reach this page.
      this.phaseTimer = setTimeout(() => {
        this.phaseExpired = true;
        this.showUpdateStatus('delayed');
      }, 60_000);
    }
    this.showUpdateStatus(this.phaseExpired ? 'delayed' : phase);
  },

  clearUpdatePhase() {
    clearTimeout(this.phaseTimer);
    this.phaseTimer = null;
    this.updatePhase = null;
    this.phaseExpired = false;
  },

  showUpdateStatus(state) {
    if (this.disconnected || this.hasBuildErrors()) return;
    if (!this.updateStatus && window.PreviewUpdateStatus) {
      this.updateStatus = new window.PreviewUpdateStatus();
    }
    this.updateStatus?.update(state);
  },

  clearUpdateStatus() {
    this.updateStatus?.destroy();
    this.updateStatus = null;
  },

  requestReload() {
    if (this.navigating) return;
    this.reloadPending = true;
    this.scheduleReload(true);
  },

  canReload() {
    return this.currentServerStatus === 'started' && !this.disconnected && !this.hasBuildErrors();
  },

  scheduleReload(resetQuietPeriod = false) {
    if (!this.reloadPending || this.navigating) return;
    if (!this.canReload()) {
      this.cancelReloadTimer();
      return;
    }
    if (this.reloadTimer !== null && !resetQuietPeriod) return;
    clearTimeout(this.reloadTimer);
    this.reloadDeadline ??= performance.now() + 2000;
    const delay = Math.max(0, Math.min(500, this.reloadDeadline - performance.now()));
    this.reloadTimer = setTimeout(() => {
      this.cancelReloadTimer();
      if (!this.canReload()) return;
      this.reloadPending = false;
      this.navigating = true;
      this.reloadPage();
    }, delay);
  },

  cancelReloadTimer() {
    clearTimeout(this.reloadTimer);
    this.reloadTimer = null;
    this.reloadDeadline = null;
  },

  // Get current server status
  getServerStatus() {
    return this.currentServerStatus;
  },

  shouldReloadCSS(added, removed, updated) {
    return !added.length && !removed.length && updated.length === 1;
  },

  reloadCSS(updatedPath) {
    for (const link of document.getElementsByTagName('link')) {
      const url = new URL(link.href);

      if (url.host === location.host && url.pathname === updatedPath) {
        const next = link.cloneNode();
        next.href = updatedPath + '?' + Math.random().toString(36).slice(2);
        next.onload = () => link.remove();
        link.parentNode.insertBefore(next, link.nextSibling);
        return;
      }
    }
    this.reloadPage();
  },

  // Reload the entire page
  reloadPage() {
    location.reload();
  },

  showErrorOverlay(errors) {
    if (this.removeErrorOverlay) this.removeErrorOverlay();
    if (typeof window.createErrorOverlay === 'function') {
      this.removeErrorOverlay = window.createErrorOverlay(errors);
    }
  },

  // Cleanup resources
  cleanup() {
    this.cancelReloadTimer();
    this.reloadPending = false;
    if (this.changeSource) {
      this.changeSource.close();
    }
    if (this.buildResultSource) {
      this.buildResultSource.close();
    }
    this.clearUpdatePhase();
    this.clearUpdateStatus();
    if (this.removeErrorOverlay) {
      this.removeErrorOverlay();
      this.removeErrorOverlay = null;
    }
  },
};

// =============================================================================
// INITIALIZATION - Run immediately, don't wait for DOMContentLoaded
// =============================================================================

// Resilient EventSource wrapper with exponential backoff + jitter.
// Native EventSource will often reconnect, but it can get stuck if the server
// returns non-SSE content or transient errors. This makes failures visible and recoverable.
function createResilientEventSource(url, { name, baseDelayMs = 500, maxDelayMs = 15000 } = {}) {
  let es = null;
  let attempt = 0;
  let reconnectTimer = null;
  let closedByUs = false;
  const listeners = new Map();

  const logPrefix = name ? `[EventSource:${name}]` : '[EventSource]';

  const cleanup = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (es) {
      es.onopen = null;
      es.onerror = null;
      try {
        es.close();
      } catch {}
      es = null;
    }
  };

  const scheduleReconnect = () => {
    if (closedByUs) return;
    if (reconnectTimer) return;

    attempt += 1;
    const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
    const jitter = Math.floor(Math.random() * 250);
    const delay = Math.min(maxDelayMs, exp + jitter);

    console.warn(`${logPrefix} disconnected; reconnecting in ${delay}ms (attempt ${attempt})`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      open();
    }, delay);
  };

  const open = () => {
    cleanup();
    try {
      es = new EventSource(url);
      for (const [type, callbacks] of listeners) {
        for (const callback of callbacks) es.addEventListener(type, callback);
      }
    } catch (err) {
      console.error(`${logPrefix} failed to construct EventSource`, err);
      scheduleReconnect();
      return;
    }

    es.onopen = () => {
      attempt = 0;
      console.log(`${logPrefix} connected`);
    };

    es.onerror = (err) => {
      // Some browsers spam onerror during normal reconnect; we still force a clean reconnect
      // if the connection is CLOSED.
      try {
        const state = es ? es.readyState : -1; // 0 CONNECTING, 1 OPEN, 2 CLOSED
        if (state === 2) {
          scheduleReconnect();
        }
      } catch {}
      // Keep a breadcrumb regardless
      console.warn(`${logPrefix} error`, err);
    };
  };

  open();

  // Keep subscriptions across replacement EventSource connections.
  const proxy = {
    addEventListener: (type, callback) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(callback);
      es?.addEventListener(type, callback);
    },
    removeEventListener: (type, callback) => {
      listeners.get(type)?.delete(callback);
      es?.removeEventListener(type, callback);
    },
    close: () => {
      closedByUs = true;
      cleanup();
      listeners.clear();
    },
    get readyState() {
      return es ? es.readyState : 2;
    },
  };

  return proxy;
}

// Initialize log collection immediately
LogCollector.init();

// Initialize hot reload when DOM is ready (for EventSource connections)
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    HotReload.init();
  });
} else {
  HotReload.init();
}

// Cleanup on page unload
window.addEventListener('beforeunload', () => {
  HotReload.cleanup();
});

// Expose modules globally for debugging
window.DevTools = {
  LogCollector,
  HotReload,
  getServerStatus: () => HotReload.getServerStatus(),
};
