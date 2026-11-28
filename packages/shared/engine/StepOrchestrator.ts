import { Steps } from "./Steps.ts";
import type { Step, StepContext } from "./Steps.ts";
import { minutesUntilNextStart, startsInWindow } from "./StartLimit.ts";
import { Trace } from "./Trace.ts";
import type { StepTrace } from "./Trace.ts";
import type { ControlStateUpdates, VehicleDecision } from "./types.ts";

// Final decision plus the control-state changes the engine applies.
export interface StepRunResult {
  decision: VehicleDecision;
  stateUpdates: ControlStateUpdates;
}

export class StepOrchestrator {
  // Evaluated in order. The first step to return a decision ends the run.
  static readonly ORDER: readonly Step[] = [
    Steps.pluggedIn,
    Steps.atHome,
    Steps.batteryAtLimit,
    Steps.mode,
    Steps.blockout,
    Steps.chargeSchedule,
    Steps.batteryPriority,
    Steps.solarTrackingGate,
    Steps.minSolarGeneration,
    Steps.minExcessSolar,
    Steps.displaced,
    Steps.insufficientSolar,
    Steps.cooldown,
    Steps.steadySolar,
    Steps.sufficientSolar,
    Steps.idle,
  ];

  // While charging is paused after a safety trip.
  static readonly PAUSED_ORDER: readonly Step[] = [
    Steps.pluggedIn,
    Steps.atHome,
    Steps.safetyPause,
  ];

  static run(
    ctx: StepContext,
    order: readonly Step[] = StepOrchestrator.ORDER,
  ): StepRunResult {
    return StepOrchestrator.holdWhileConditioning(
      ctx.state,
      StepOrchestrator.limitStarts(
        ctx,
        StepOrchestrator.runFrom(ctx, order, 0, []),
      ),
    );
  }

  // A start past the limit waits until an earlier one leaves the window. A
  // manual Charge Now is the user's own call and is never held back, and a
  // start the car did not take is retried, as it was already counted.
  private static limitStarts(
    ctx: StepContext,
    result: StepRunResult,
  ): StepRunResult {
    const { decision } = result;
    if (decision.action !== "start" || decision.reason === "charge_now") {
      return result;
    }
    const { recentStarts, lastSwitch } = ctx.cs;
    if (lastSwitch === "start") return result;
    const waitMinutes = minutesUntilNextStart(recentStarts, ctx.timestamp);
    if (waitMinutes === 0) return result;
    const starts = startsInWindow(recentStarts, ctx.timestamp).length;
    return {
      decision: {
        action: "none",
        reason: "cooldown",
        detail:
          `Start limit — ${starts} starts in the last hour, next start in ${waitMinutes} min`,
        targetAmps: null,
        checks: [...decision.checks, Trace.startLimit(starts, waitMinutes)],
      },
      // Keep a solar-only blockout's settle clock running, so the start goes
      // ahead as soon as the limit allows.
      stateUpdates: { solarReadySince: ctx.cs.solarReadySince },
    };
  }

  // A car heating or cooling itself on the cable reports the draw as
  // charging and keeps drawing through a stop, so stopping (or counting down
  // to a stop) only spams commands. Hold it at minimum amps instead, which
  // is the least it can take from the wall; the car tops up the rest from
  // its battery. Stop mode is the user's own call and still stops.
  private static holdWhileConditioning(
    state: StepContext["state"],
    result: StepRunResult,
  ): StepRunResult {
    const { decision } = result;
    if (state.isConditioning !== true || !state.isCharging) return result;
    if (decision.reason === "mode_stop") return result;
    if (decision.action !== "stop" && decision.reason !== "grace_period") {
      return result;
    }
    const min = state.chargeAmpsMin;
    const lower = state.chargeAmps > min;
    return {
      decision: {
        action: lower ? "adjust_amps" : "none",
        reason: "conditioning",
        detail: lower
          ? `Adjust to ${min}A (min) — car is preheating, a stop would not end the draw`
          : `Holding at ${min}A — car is preheating, a stop would not end the draw`,
        targetAmps: lower ? min : null,
        checks: [...decision.checks, Trace.conditioning(decision.detail)],
      },
      stateUpdates: { graceStartedAt: null, graceNotified: false },
    };
  }

  private static runFrom(
    ctx: StepContext,
    order: readonly Step[],
    index: number,
    collected: StepTrace[],
  ): StepRunResult {
    const step = order[index];
    if (!step) throw new Error("Step pipeline ended without a decision");
    const result = step(ctx);
    const checks = [...collected, ...result.trace];
    if (!result.decision) {
      return StepOrchestrator.runFrom(ctx, order, index + 1, checks);
    }
    return {
      decision: { ...result.decision, checks },
      stateUpdates: result.stateUpdates ?? {},
    };
  }
}
