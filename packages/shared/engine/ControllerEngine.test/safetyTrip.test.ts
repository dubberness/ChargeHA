import { describe, it } from "@std/testing/bdd";
import { expect } from "@std/expect";
import { ControllerEngine } from "../ControllerEngine.ts";
import { makeInput } from "../test-helpers/controller-engine.ts";
import type { VehicleMode } from "../../types.ts";

describe("ControllerEngine — safety trips", () => {
  const T0 = 1_000_000_000;
  const MINUTE = 60_000;

  // One loop at `minute` past T0. Plenty of solar, so an idle car is started.
  function tick(
    engine: ControllerEngine,
    minute: number,
    { mode = "auto", charging = false }: {
      mode?: VehicleMode;
      charging?: boolean;
    } = {},
  ) {
    return engine.decide(makeInput({
      vehicle: { mode, state: { isCharging: charging } },
      timestamp: T0 + minute * MINUTE,
    })).decisions.get("V1");
  }

  describe("start limit", () => {
    it("holds back a third start within the hour", () => {
      const engine = new ControllerEngine();

      expect(tick(engine, 0)?.action).toBe("start");
      expect(tick(engine, 5, { mode: "stop", charging: true })?.action)
        .toBe("stop");
      expect(tick(engine, 10)?.action).toBe("start");
      expect(tick(engine, 15, { mode: "stop", charging: true })?.action)
        .toBe("stop");

      const held = tick(engine, 20);
      expect(held?.action).toBe("none");
      expect(held?.reason).toBe("cooldown");
      expect(held?.detail).toBe(
        "Start limit — 2 starts in the last hour, next start in 41 min",
      );
      expect(held?.checks.at(-1)?.check).toBe("start_limit");
    });

    it("starts again once the first start leaves the window", () => {
      const engine = new ControllerEngine();
      tick(engine, 0);
      tick(engine, 5, { mode: "stop", charging: true });
      tick(engine, 10);
      tick(engine, 15, { mode: "stop", charging: true });

      expect(tick(engine, 60)?.action).toBe("none");
      expect(tick(engine, 61)?.action).toBe("start");
    });

    it("counts a start the car did not take once", () => {
      const engine = new ControllerEngine();
      tick(engine, 0);
      expect(tick(engine, 1)?.action).toBe("start");
      tick(engine, 5, { mode: "stop", charging: true });

      expect(tick(engine, 10)?.action).toBe("start");
      expect(engine.getControlState("V1").recentStarts).toHaveLength(2);
    });

    it("retries the start that reached the limit", () => {
      const engine = new ControllerEngine();
      tick(engine, 0);
      tick(engine, 5, { mode: "stop", charging: true });
      tick(engine, 10);

      expect(tick(engine, 11)?.action).toBe("start");
    });

    it("never holds back Charge Now", () => {
      const engine = new ControllerEngine();
      tick(engine, 0);
      tick(engine, 5, { mode: "stop", charging: true });
      tick(engine, 10);
      tick(engine, 15, { mode: "stop", charging: true });

      const decision = tick(engine, 20, { mode: "charge_now" });
      expect(decision?.action).toBe("start");
      expect(decision?.reason).toBe("charge_now");
    });

    it("counts starts from before a restart", () => {
      const engine = new ControllerEngine();
      engine.seedSwitches("V1", [
        { action: "stop", at: T0 + 15 * MINUTE },
        { action: "start", at: T0 },
        { action: "start", at: T0 + 10 * MINUTE },
        { action: "stop", at: T0 + 5 * MINUTE },
      ]);

      expect(tick(engine, 20)?.action).toBe("none");
      expect(tick(engine, 61)?.action).toBe("start");
    });
  });

  describe("paused after a safety trip", () => {
    const paused = {
      chargingEnabled: false,
      pausedUntil: T0 + 30 * MINUTE,
    };

    it("stops a car that starts itself", () => {
      const engine = new ControllerEngine();

      const decision = engine.decide(makeInput({
        vehicle: { state: { isCharging: true, chargeAmps: 16 } },
        configOverrides: paused,
        timestamp: T0,
      })).decisions.get("V1");

      expect(decision?.action).toBe("stop");
      expect(decision?.reason).toBe("safety_pause");
      expect(decision?.detail).toBe(
        "Stop — paused after a safety trip, resumes in 30 min",
      );
    });

    it("does not start, however much solar there is", () => {
      const engine = new ControllerEngine();

      const decision = engine.decide(makeInput({
        energyOverrides: { solarProductionW: 9000, gridPowerW: -7000 },
        configOverrides: paused,
        timestamp: T0 + 29.5 * MINUTE,
      })).decisions.get("V1");

      expect(decision?.action).toBe("none");
      expect(decision?.reason).toBe("safety_pause");
      expect(decision?.detail).toBe(
        "Paused after a safety trip — resumes in 1 min",
      );
    });

    it("holds a preheating car at minimum amps instead of stopping it", () => {
      const engine = new ControllerEngine();

      const decision = engine.decide(makeInput({
        vehicle: {
          state: { isCharging: true, isConditioning: true, chargeAmps: 5 },
        },
        configOverrides: paused,
        timestamp: T0,
      })).decisions.get("V1");

      expect(decision?.action).toBe("none");
      expect(decision?.reason).toBe("conditioning");
    });

    it("leaves an unplugged car alone", () => {
      const engine = new ControllerEngine();

      const decision = engine.decide(makeInput({
        vehicle: { state: { isPluggedIn: false } },
        configOverrides: paused,
        timestamp: T0,
      })).decisions.get("V1");

      expect(decision?.action).toBe("none");
      expect(decision?.reason).toBe("not_plugged_in");
    });

    it("leaves the car alone when charging is off without a pause", () => {
      const engine = new ControllerEngine();

      const decision = engine.decide(makeInput({
        vehicle: { state: { isCharging: true, chargeAmps: 16 } },
        configOverrides: { chargingEnabled: false, pausedUntil: null },
        timestamp: T0,
      })).decisions.get("V1");

      expect(decision?.action).toBe("none");
      expect(decision?.reason).toBe("charging_disabled");
    });
  });
});
