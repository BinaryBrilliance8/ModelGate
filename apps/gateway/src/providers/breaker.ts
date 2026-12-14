export type CircuitState = 'open' | 'closed' | 'half-open';
type Outcome = 'success' | 'failure' | 'neutral';
type Ticket = { epoch: number; probe: boolean };

// Synchronous admission and settlement on one JS event loop. Each process
// protects its own outbound pool. A stale completion cannot reset a new epoch.
export class Breaker {
  private epoch = 0;
  private failures = 0;
  private until: number | null = null;
  private probing = false;

  constructor(
    private readonly threshold: number,
    private readonly cooldownMs: number,
    private readonly now: () => number = () => performance.now(),
  ) {}

  state(): CircuitState {
    if (this.until === null) return 'closed';
    return this.now() < this.until ? 'open' : 'half-open';
  }

  acquire(): Ticket | null {
    const state = this.state();
    if (state === 'open' || this.probing) return null;
    this.probing = state === 'half-open';
    return { epoch: this.epoch, probe: this.probing };
  }

  settle(ticket: Ticket, outcome: Outcome): void {
    if (ticket.epoch !== this.epoch) return;
    if (ticket.probe) {
      this.probing = false;
      this.epoch++;
    }
    if (outcome === 'neutral') return;
    if (outcome === 'success') {
      this.failures = 0;
      this.until = null;
      return;
    }
    if (ticket.probe || ++this.failures >= this.threshold) {
      this.until = this.now() + this.cooldownMs;
      this.epoch++;
    }
  }
}
