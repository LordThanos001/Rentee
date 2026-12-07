import type { CountPurpose } from './prepared-token-count.ts';

/** A remote-work reservation; settlement releases unused time and is idempotent. */
export interface CountBudgetLease {
  readonly timeoutMs: number;
  settle(elapsedMs: number): void;
}

/** One model step's remote counting allowance, shared by compaction and final admission. */
export class TokenCountBudget {
  #spent = 0;
  #reserved = 0;

  reserve(purpose: CountPurpose): CountBudgetLease | null {
    const finalReserve = purpose === 'final' || purpose === 'summary' ? 0 : 3_000;
    const available = 12_000 - this.#spent - this.#reserved - finalReserve;
    if (available <= 0) {
      return null;
    }
    const timeoutMs = Math.min(3_000, available);
    this.#reserved += timeoutMs;
    let settled = false;
    return {
      timeoutMs,
      settle: (elapsedMs) => {
        if (settled) {
          return;
        }
        settled = true;
        this.#reserved -= timeoutMs;
        this.#spent += Math.max(0, elapsedMs);
      },
    };
  }
}
