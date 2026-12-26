// The step hash chain: every model turn and every tool call of a run is one
// step whose hash covers the previous step's hash, so the receipt's head
// commits to the whole ordered run. Steps hold digests, not content.

import { digestOf } from "./jcs.mjs";

export const GENESIS = "0".repeat(64);

export class StepChain {
  constructor() {
    this.steps = [];
    this.head = GENESIS;
  }

  /** Append one step (fields are digests and short codes only). */
  append(fields) {
    const body = { index: this.steps.length, prev: this.head, ...fields };
    const hash = digestOf(body);
    const step = { ...body, hash };
    this.steps.push(step);
    this.head = hash;
    return step;
  }
}

/** Recompute a chain: null when it is consistent, otherwise why not. */
export function checkChain(steps, head) {
  let prev = GENESIS;
  for (let i = 0; i < steps.length; i++) {
    const { hash, ...body } = steps[i];
    if (body.index !== i) {
      return `step ${i}: index ${body.index}`;
    }
    if (body.prev !== prev) {
      return `step ${i}: prev does not match`;
    }
    if (digestOf(body) !== hash) {
      return `step ${i}: hash does not match`;
    }
    prev = hash;
  }
  return prev === head ? null : "head does not match the last step";
}
