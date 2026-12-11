type Transition = { from: number; to: number; startTime: number };

export const ANIMATION_FRAME_MS = 1000 / 60;
export const ANIMATION_DURATION_MS = 300;

export function motionEnabled() {
  return process.env.LLM_DECK_REDUCED_MOTION !== "1";
}

export function easeOutCubic(t: number) {
  return 1 - (1 - Math.max(0, Math.min(1, t))) ** 3;
}

export class NumberAnimator {
  private readonly transitions = new Map<string, Transition>();

  constructor(private readonly duration = ANIMATION_DURATION_MS) {}

  value(key: string, next: number | undefined, now = Date.now()): number | undefined {
    if (next == null || !Number.isFinite(next)) {
      this.transitions.delete(key);
      return undefined;
    }
    const transition = this.transitions.get(key);
    if (!transition) {
      this.transitions.set(key, { from: next, to: next, startTime: now });
      return next;
    }

    const elapsed = now - transition.startTime;
    if (elapsed >= this.duration) transition.from = transition.to;
    const current = transition.from === transition.to ? transition.to
      : transition.from + (transition.to - transition.from) * easeOutCubic(elapsed / this.duration);
    if (Math.abs(next - transition.to) > 1e-6) {
      transition.from = current;
      transition.to = next;
      transition.startTime = now;
    }
    return current;
  }

  // A transition stays active until its final value has been sampled.
  get active() {
    for (const { from, to } of this.transitions.values()) {
      if (from !== to) return true;
    }
    return false;
  }
}
