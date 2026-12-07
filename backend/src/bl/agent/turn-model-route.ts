import { isRecord } from '../../util/type-guards.ts';
import { resolveAgentModelConfig, type ResolvedAgentModelConfig } from './agent-model-settings.ts';

const FRESH_MS = 30_000;
const REQUEST_TIMEOUT_MS = 5_000;

export type TurnModelRouteOptions = {
  /** The platform gateway, e.g. `https://…/api/gateway`. */
  gatewayBaseUrl: string;
  accessKey: string;
  fetch?: typeof fetch;
  now?: () => number;
};

/**
 * Which model each turn runs on. The platform answers with the configured model, or with its
 * free model when the owner's credits run low; the answer is cached and refreshed in the
 * background, so starting a turn never waits for it. Until the first answer arrives, and whenever
 * the platform cannot be reached, turns keep the last known answer or the configured model.
 */
export class TurnModelRoute {
  readonly #url: string;
  readonly #accessKey: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #answer: { configured: string; modelId: string; at: number } | null = null;
  #inFlight: Promise<void> | null = null;

  constructor(options: TurnModelRouteOptions) {
    this.#url = `${options.gatewayBaseUrl}/model-route`;
    this.#accessKey = options.accessKey;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
  }

  /** The inference settings for a turn starting now; owner settings apply to the configured model only. */
  inferenceFor(configured: ResolvedAgentModelConfig): ResolvedAgentModelConfig {
    const modelId = this.modelFor(configured.modelId);
    return modelId === configured.modelId ? configured : resolveAgentModelConfig(modelId);
  }

  modelFor(configured: string): string {
    return this.#answer?.configured === configured ? this.#answer.modelId : configured;
  }

  /** Asks again in the background when there is no answer or it is older than 30 seconds. */
  refreshIfStale(configured: string): Promise<void> {
    const answer = this.#answer;
    if (answer?.configured === configured && this.#now() - answer.at < FRESH_MS) {
      return Promise.resolve();
    }
    return this.refresh(configured);
  }

  /** Asks the platform again; one request at a time, and a failure keeps the previous answer. */
  refresh(configured: string): Promise<void> {
    if (!this.#inFlight) {
      this.#inFlight = this.#request(configured).finally(() => {
        this.#inFlight = null;
      });
    }
    return this.#inFlight;
  }

  async #request(configured: string): Promise<void> {
    try {
      const response = await this.#fetch(`${this.#url}?model=${encodeURIComponent(configured)}`, {
        headers: { 'X-Access-Key': this.#accessKey },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        console.warn(`[turn-model-route] check failed with HTTP ${response.status}`);
        return;
      }
      const body: unknown = await response.json();
      if (!isRecord(body) || typeof body.modelId !== 'string' || body.modelId === '') {
        console.warn('[turn-model-route] check returned no model');
        return;
      }
      if (body.modelId !== this.modelFor(configured)) {
        console.info(
          `[turn-model-route] turns now run on ${body.modelId} (configured: ${configured})`,
        );
      }
      this.#answer = { configured, modelId: body.modelId, at: this.#now() };
    } catch (error) {
      console.warn('[turn-model-route] check failed:', error);
    }
  }
}
