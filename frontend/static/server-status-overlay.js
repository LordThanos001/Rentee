import { createAgentActivityMark } from './agent-activity-mark/mark.js';

/** Preview status with its own palette, available before the application's JavaScript or styles. */
class PreviewUpdateStatus {
  #host;
  #label;
  #indicator;
  #root;
  #wasInert;
  #previousFocus;
  #state;
  #syncActivity = () => {
    const isActive =
      (this.#state === 'build_in_progress' || this.#state === 'starting') &&
      document.visibilityState === 'visible';
    this.#indicator.toggleAttribute('data-animated', isActive);
    this.#label.toggleAttribute('data-animated', isActive);
  };

  constructor() {
    this.#host = document.createElement('agent-preview-status');
    this.#host.id = 'preview-update-status';
    const shadow = this.#host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial;
        color-scheme: light;
        position: fixed;
        inset: 0;
        z-index: 9998;
        background: transparent;
        pointer-events: auto;
      }
      .panel {
        --preview-surface: hsl(0 0% 100%);
        --preview-tile: rgb(0 0 0 / 0.065);
        --preview-ink: rgb(42 42 42);
        --preview-text: hsl(220 8.9% 46.1%);
        --preview-border: hsl(220 13% 91%);
        position: absolute;
        inset-block-start: max(16px, env(safe-area-inset-top));
        inset-inline-end: max(16px, env(safe-area-inset-right));
        display: flex;
        align-items: center;
        gap: 8px;
        box-sizing: border-box;
        inline-size: max-content;
        max-inline-size: min(320px, calc(100% - 32px));
        padding: 12px 16px;
        border: 1px solid var(--preview-border);
        border-radius: 12px;
        background: var(--preview-surface);
        color: var(--preview-ink);
        text-align: start;
        font: 500 14px/20px ui-sans-serif, -apple-system, system-ui, sans-serif;
      }
      .activity-tile {
        display: flex;
        align-items: center;
        justify-content: center;
        flex: none;
        inline-size: 28px;
        block-size: 28px;
        border-radius: 8px;
        background: var(--preview-tile);
      }
      .message {
        min-inline-size: 0;
        overflow-wrap: anywhere;
        color: var(--preview-text);
      }
      .message[data-animated] {
        background-image: linear-gradient(
          110deg,
          var(--preview-text) 35%,
          var(--preview-ink) 50%,
          var(--preview-text) 65%
        );
        background-size: 200% 100%;
        background-clip: text;
        -webkit-background-clip: text;
        color: transparent;
        animation: preview-text-shimmer 2.5s linear infinite;
      }
      @keyframes preview-text-shimmer {
        from { background-position: 200% 0; }
        to { background-position: -200% 0; }
      }
      @media (prefers-reduced-motion: reduce) {
        .message[data-animated] {
          animation: none;
          background: none;
          color: var(--preview-text);
        }
      }
      @media (forced-colors: active) {
        .message[data-animated] {
          animation: none;
          background: none;
          color: CanvasText;
        }
      }
    `;
    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.setAttribute('role', 'status');
    panel.setAttribute('aria-live', 'polite');
    panel.setAttribute('aria-atomic', 'true');
    const tile = document.createElement('span');
    tile.className = 'activity-tile';
    tile.setAttribute('aria-hidden', 'true');
    this.#indicator = createAgentActivityMark();
    tile.appendChild(this.#indicator);
    this.#label = document.createElement('span');
    this.#label.className = 'message';
    panel.append(tile, this.#label);
    shadow.append(style, panel);
    this.#root = document.getElementById('root');
    this.#wasInert = this.#root?.inert;
    this.#previousFocus = document.activeElement;
    if (this.#root) this.#root.inert = true;
    document.body.appendChild(this.#host);
    document.addEventListener('visibilitychange', this.#syncActivity);
  }

  update(state) {
    if (this.#state === state) return;
    this.#state = state;
    const labels = {
      build_in_progress: 'Server is building',
      starting: 'Server is starting',
      unavailable: 'Preview unavailable',
      crashed: 'Preview stopped unexpectedly',
      delayed: 'Preview update is taking longer than expected',
    };
    this.#label.textContent = labels[state] ?? labels.unavailable;
    this.#syncActivity();
  }

  destroy() {
    document.removeEventListener('visibilitychange', this.#syncActivity);
    this.#host.remove();
    if (this.#root) this.#root.inert = this.#wasInert;
    if (this.#previousFocus instanceof HTMLElement && this.#previousFocus.isConnected) {
      this.#previousFocus.focus({ preventScroll: true });
    }
  }
}

window.PreviewUpdateStatus = PreviewUpdateStatus;
