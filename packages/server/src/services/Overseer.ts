import { localDateStr } from "@chargeha/shared/timezone";
import type { InternalConfig } from "@chargeha/shared/configSections";
import type { AppDatabase } from "../db/AppDatabase.ts";
import type { SystemAlert } from "../db/types.ts";
import type { ConfigService } from "./ConfigService.ts";
import type { TypedEventEmitter } from "./TypedEventEmitter.ts";
import type { Logger } from "../lib/Logger.ts";

const CHECK_INTERVAL_MS = 60_000;
const WINDOW_MINUTES = 60;
const MAX_TRANSITIONS = 3;
// The first trip of a day pauses charging for this long, keeping the car
// stopped, then turns it back on. A second trip the same day leaves charging
// off, and the car alone, until it is turned back on.
const PAUSE_MINUTES = 60;

export class Overseer {
  private readonly db: AppDatabase;
  private readonly configService: ConfigService;
  private readonly eventEmitter: TypedEventEmitter;
  private readonly logger: Logger;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    db: AppDatabase,
    configService: ConfigService,
    eventEmitter: TypedEventEmitter,
    logger: Logger,
  ) {
    this.db = db;
    this.configService = configService;
    this.eventEmitter = eventEmitter;
    this.logger = logger;
    this.start();
  }

  private start(): void {
    this.logger.info("Started — monitoring for charge oscillation");
    this.timer = setInterval(() => this.check(), CHECK_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async check(): Promise<void> {
    try {
      // Ignore transitions that already caused a previous trip.
      // Without this, re-enabling charging would immediately re-trip
      // because the same transitions are still within the window.
      const internal = await this.configService.getInternal();
      if (await this.resumeIfDue(internal)) return;
      const { oscillationTripAt } = internal;
      const rows = await this.db.getRecentStateChanges(
        WINDOW_MINUTES,
        oscillationTripAt || undefined,
      );
      if (rows.length === 0) return;

      // Group by vehicle
      const byVehicle = Map.groupBy(rows, (row) => row.vehicleId);

      // Count transitions per vehicle and find the first one to trip
      const trippable = [...byVehicle.entries()]
        .map(([vehicleId, vehicleRows]) => {
          // A stop before the first start ended a cycle that began outside the
          // window, so counting it would trip after two cycles instead of three
          const firstStart = vehicleRows.findIndex((row) =>
            row.action === "start"
          );
          const actions = firstStart === -1
            ? []
            : vehicleRows.slice(firstStart);
          const { transitions, cycles } = actions.slice(1).reduce(
            (acc, action, i) => {
              if (action.action !== actions[i].action) {
                return {
                  transitions: acc.transitions + 1,
                  cycles: acc.cycles + (action.action === "stop" ? 1 : 0),
                };
              }
              return acc;
            },
            { transitions: 0, cycles: 0 },
          );
          return { vehicleId, actions, transitions, cycles };
        })
        .find(({ actions, transitions }) => {
          if (transitions <= MAX_TRANSITIONS) return false;
          // Only trip when the last logged action is "stop" so the vehicle
          // is already stopped before we disable the charge controller.
          // If the vehicle is mid-charge (last action "start"), wait for the
          // controller to stop it naturally, then trip on the next check.
          const lastAction = actions[actions.length - 1].action;
          return lastAction === "stop";
        });

      if (trippable) {
        const vehicleName = trippable.actions[0].vehicleName;
        await this.trip(
          trippable.vehicleId,
          vehicleName,
          trippable.cycles,
          oscillationTripAt,
        );
      }
    } catch (error) {
      this.logger.error("Check error:", error);
    }
  }

  // Turns charging back on once a trip's pause is over. The alert banner is
  // swapped for a note saying so, unless it was already dismissed.
  private async resumeIfDue(internal: InternalConfig): Promise<boolean> {
    const { chargingDisabledReason, chargingResumeAt, systemAlert } = internal;
    if (chargingDisabledReason !== "safety_trip") return false;
    const resumeAt = Date.parse(chargingResumeAt);
    if (Number.isNaN(resumeAt) || Date.now() < resumeAt) return false;

    await this.configService.setCharging({ chargingEnabled: true });
    const note = resumedAlert(systemAlert, await this.timezone());
    if (note) {
      await this.configService.setInternal({
        systemAlert: JSON.stringify(note),
      });
    }
    this.logger.info("Safety pause over — charging turned back on");
    return true;
  }

  private async trip(
    vehicleId: string,
    vehicleName: string,
    cycles: number,
    previousTripAt: string,
  ): Promise<void> {
    const now = new Date();
    const timezone = await this.timezone();
    const trippedToday = sameLocalDay(previousTripAt, now, timezone);
    const resumeAt = trippedToday
      ? null
      : new Date(now.getTime() + PAUSE_MINUTES * 60_000);
    const cause =
      `${vehicleName} had ${cycles} start/stop cycles in ${WINDOW_MINUTES} minutes`;
    const outcome = resumeAt
      ? `Pausing charging for ${PAUSE_MINUTES} minutes.`
      : "Second trip today — disabling charging.";

    this.logger.error(`SAFETY TRIP — ${cause} (${vehicleId}). ${outcome}`);

    const alert: SystemAlert = {
      message: tripMessage(cause, resumeAt, timezone),
      timestamp: now.toISOString(),
      vehicleId,
      vehicleName,
    };
    await this.configService.disableChargingForSafetyTrip(alert, resumeAt);
    await this.configService.setInternal({
      oscillationTripAt: toSqliteUtc(now),
    });

    this.eventEmitter.emit("safety_trip", {
      vehicleId,
      vehicleName,
      cycles,
      windowMinutes: WINDOW_MINUTES,
      pausedMinutes: resumeAt ? PAUSE_MINUTES : null,
    });
  }

  private async timezone(): Promise<string> {
    const { timezone } = await this.configService.getSystem();
    return timezone || "UTC";
  }
}

function tripMessage(
  cause: string,
  resumeAt: Date | null,
  timezone: string,
): string {
  if (!resumeAt) {
    return `Charging disabled: ${cause}, after an earlier trip today. ChargeHA has stopped controlling the car. Re-enable charging from Settings when ready.`;
  }
  const resumes = clockTime(resumeAt, timezone);
  return `Charging paused: ${cause}, which may indicate oscillation. The car is kept stopped, and charging turns back on by itself at ${resumes}.`;
}

// Whether the previous trip (SQLite UTC time, or empty) was on the same
// local day as `now`.
function sameLocalDay(
  previousTripAt: string,
  now: Date,
  timezone: string,
): boolean {
  if (previousTripAt === "") return false;
  const previousDay = localDateStr(fromSqliteUtc(previousTripAt), timezone);
  return previousDay === localDateStr(now, timezone);
}

// The note left on the dashboard once a pause is over. Null when the trip's
// alert is gone (dismissed) or unreadable.
function resumedAlert(
  systemAlert: string,
  timezone: string,
): SystemAlert | null {
  const trip = parseAlert(systemAlert);
  if (!trip) return null;
  const now = new Date();
  return {
    ...trip,
    message: `Charging was paused at ${
      clockTime(new Date(trip.timestamp), timezone)
    } because ${trip.vehicleName} kept starting and stopping, and turned back on by itself at ${
      clockTime(now, timezone)
    }.`,
    timestamp: now.toISOString(),
  };
}

function parseAlert(raw: string): SystemAlert | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as SystemAlert;
  } catch {
    return null;
  }
}

function clockTime(instant: Date, timezone: string): string {
  return new Intl.DateTimeFormat("en-AU", {
    timeZone: timezone,
    hour: "numeric",
    minute: "2-digit",
  }).format(instant);
}

// controller_logs.timestamp and oscillation_trip_at use SQLite's UTC
// datetime format: "YYYY-MM-DD HH:MM:SS".
function toSqliteUtc(instant: Date): string {
  return instant.toISOString().replace("T", " ").replace(/\.\d+Z$/, "");
}

function fromSqliteUtc(value: string): Date {
  return new Date(`${value.replace(" ", "T")}Z`);
}
