/**
 * EPIC-260 / SLICE-260-4 — deterministic settlement doubles for tests
 * and offline demo runs (mirrors providers.ts FakeProviderAdapter).
 *
 * FakeEscrowAdapter simulates the TaskEscrow hold lifecycle in-memory:
 * deposit → held; approveRelease → held+approved; release → released;
 * reclaim → reclaimed (held+unapproved only — matching the contract:
 * reclaim after poster approval reverts). Txs get deterministic
 * 0x-hashes with auto-confirmed receipts — override `receipts` to
 * script pending/reverted/unavailable observations.
 *
 * FakeVerifierAdapter returns a scripted outcome; `failNext` throws
 * once (VERIFIER_UNAVAILABLE path).
 */

import type {
  EscrowAdapter,
  EscrowHoldView,
  EscrowReceiptView,
  EscrowTxRef,
  VerifierAdapter,
  VerifierCheckInput,
  VerifierCheckResult,
  VerifierOutcome,
} from "./settlement-contracts";

export class FakeEscrowAdapter implements EscrowAdapter {
  readonly holds = new Map<string, EscrowHoldView>();
  readonly receipts = new Map<string, EscrowReceiptView>();
  readonly calls: string[] = [];
  private nonce = 0;
  /** Inject a chain fault: the next matching op throws. */
  failNext: Partial<
    Record<
      "deposit" | "approveRelease" | "release" | "reclaim" | "receipt" | "hold",
      Error
    >
  > = {};

  constructor(
    private readonly id = "fake-escrow",
    private readonly poster = "0x00000000000000000000000000000000fa4e5017",
    /** epoch-seconds clock — the adapter seam isn't given the domain
     *  clock, so tests inject theirs for the reclaim deadline. */
    private readonly nowSec: () => number = () =>
      Math.floor(Date.now() / 1000),
  ) {}

  private tx(op: string, ref: string): EscrowTxRef {
    this.calls.push(`${op}:${ref}`);
    const txHash = `0x${(this.nonce++).toString(16).padStart(64, "0")}`;
    this.receipts.set(txHash, {
      status: "confirmed",
      blockNumber: 100 + this.nonce,
      confirmations: 12,
    });
    return { txHash };
  }

  async deposit(input: {
    jobRef: string;
    claimer: string;
    amountAtomic: string;
  }): Promise<EscrowTxRef> {
    if (this.failNext.deposit) throw this.failNext.deposit;
    const existing = this.holds.get(input.jobRef);
    if (existing && existing.state !== "none") {
      throw new Error(`hold ${input.jobRef} already ${existing.state}`);
    }
    this.holds.set(input.jobRef, {
      state: "held",
      approved: false,
      poster: this.poster,
      claimer: input.claimer,
      amountAtomic: input.amountAtomic,
      timeoutAt: this.nowSec() + 7 * 24 * 3600,
    });
    return this.tx("deposit", input.jobRef);
  }

  async approveRelease(input: { jobRef: string }): Promise<EscrowTxRef> {
    if (this.failNext.approveRelease) throw this.failNext.approveRelease;
    const h = this.holds.get(input.jobRef);
    if (!h || h.state !== "held") throw new Error("no held escrow");
    this.holds.set(input.jobRef, { ...h, approved: true });
    return this.tx("approveRelease", input.jobRef);
  }

  async release(input: { jobRef: string }): Promise<EscrowTxRef> {
    if (this.failNext.release) throw this.failNext.release;
    const h = this.holds.get(input.jobRef);
    if (!h || h.state !== "held" || !h.approved) {
      throw new Error("release requires held+approved");
    }
    this.holds.set(input.jobRef, { ...h, state: "released" });
    return this.tx("release", input.jobRef);
  }

  async reclaim(input: { jobRef: string }): Promise<EscrowTxRef> {
    if (this.failNext.reclaim) throw this.failNext.reclaim;
    const h = this.holds.get(input.jobRef);
    if (!h || h.state !== "held" || h.approved) {
      throw new Error("reclaim requires held+unapproved");
    }
    this.holds.set(input.jobRef, { ...h, state: "reclaimed" });
    return this.tx("reclaim", input.jobRef);
  }

  async hold(jobRef: string): Promise<EscrowHoldView> {
    if (this.failNext.hold) throw this.failNext.hold;
    return this.holds.get(jobRef) ?? { state: "none", approved: false };
  }

  async receipt(txHash: string): Promise<EscrowReceiptView | null> {
    if (this.failNext.receipt) throw this.failNext.receipt;
    return this.receipts.get(txHash) ?? null;
  }

  chainId(): string {
    return `${this.id}-chain`;
  }

  posterAddress(): string | null {
    return this.poster;
  }
}

export class FakeVerifierAdapter implements VerifierAdapter {
  outcome: VerifierOutcome = "APPROVE";
  signature = "0xfakeverdict";
  signer = "0x00000000000000000000000000000000000000ff";
  /** Throw on next verify → VERIFIER_UNAVAILABLE path. */
  failNext?: Error;
  seen: VerifierCheckInput[] = [];

  async verify(input: VerifierCheckInput): Promise<VerifierCheckResult> {
    this.seen.push(input);
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = undefined;
      throw e;
    }
    return {
      outcome: this.outcome,
      signature: this.signature,
      signer: this.signer,
    };
  }
}
