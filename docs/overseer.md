# Overseer

The overseer is a safety watchdog that monitors the charge controller's decision
logs for signs of oscillation — rapid start/stop cycling that could damage
vehicle charging hardware or the electrical system. It runs independently from
the controller on its own timer.

Source: `server/src/services/Overseer.ts`

## How it works

Every **60 seconds**, the overseer:

1. Queries `controller_logs` for all `start` and `stop` actions from the last
   **60 minutes**, ignoring any transitions before the last trip (so re-enabling
   charging doesn't immediately re-trip on the same history)
2. Groups those rows by vehicle ID (ordered by timestamp)
3. Counts **transitions** — each time the action flips between `start` and
   `stop`
4. If any vehicle exceeds **3 transitions** in the window, the overseer trips

### What counts as a transition

Only `start` and `stop` log entries are queried. Other actions (`adjust_amps`,
`none`) are ignored entirely.

A transition is when consecutive entries for the same vehicle alternate:

- `start` → `stop` = 1 transition
- `stop` → `start` = 1 transition
- `start` → `start` = 0 transitions (duplicate, no change)
- `stop` → `stop` = 0 transitions (duplicate, no change)

So a sequence of `start, stop, start, stop` = 3 transitions, which is within the
limit. Add one more (`start, stop, start, stop, start`) = 4 transitions, which
triggers a trip.

A `stop` before the vehicle's first `start` in the window is ignored. It ended a
cycle that began before the window, so counting it would trip after two full
cycles instead of three.

### Safety gate

The overseer only trips when the last logged action for the vehicle is `stop`.
If the vehicle is mid-charge (last action is `start`), it waits for the
controller to stop it naturally, then trips on the next check cycle. This avoids
disabling the controller while a vehicle is actively drawing power.

## What happens when it trips

The first trip of a local day **pauses** charging for an hour. A second trip the
same day **disables** it until someone turns it back on.

The overseer calls
`ConfigService.disableChargingForSafetyTrip(alert, resumeAt)`, which writes four
config values:

1. **`charging_enabled` = `"false"`** — Charging is off.

2. **`charging_disabled_reason` = `"safety_trip"`** — Records why charging is
   off. `ConfigService.setCharging()` sets it to `"user"` when charging is
   turned off in Settings and clears it when charging is turned back on.

3. **`charging_resume_at`** — When a paused trip turns charging back on (ISO
   time), or empty when the trip disables charging.

4. **`system_alert`** — A JSON payload stored in the config table:
   ```json
   {
     "message": "Charging paused: Model 3 had 3 start/stop cycles in 60 minutes, which may indicate oscillation. The car is kept stopped, and charging turns back on by itself at 2:30 pm.",
     "timestamp": "2026-03-02T10:30:00.000Z",
     "vehicleId": "LRW3E7EK...",
     "vehicleName": "Model 3"
   }
   ```

While paused, the controller still runs, but only to keep the car stopped: a car
that starts itself (a schedule in the car, or plugging in) is stopped, and
nothing is started. A car preheating on the cable is held at minimum amps, as it
always is. Without a pause the controller returns `none` for every vehicle and
leaves the car alone, so the car may charge itself on its own schedule.

The overseer then writes **`oscillation_trip_at`** (the trip timestamp) through
`ConfigService.setInternal()`. On subsequent checks, the overseer ignores
transitions before this time, so re-enabling charging doesn't immediately
re-trip. It also tells the overseer whether an earlier trip was today.

The overseer emits a `safety_trip` event on the `TypedEventEmitter` (with
`pausedMinutes`, or null when charging is disabled) and logs an error with the
vehicle name, ID, and cycle count. `NotificationListener` subscribes to
`safety_trip` and forwards it to `NotificationService` for user delivery — the
overseer itself never calls `NotificationService` directly.

Only one trip is processed per check cycle (it stops after the first vehicle
that exceeds the threshold).

## Resuming after a pause

On each check, before looking for oscillation, the overseer looks at
`charging_resume_at`. Once that time has passed and charging is still off for a
safety trip, it turns charging back on through `ConfigService.setCharging()` and
replaces the alert with a note that charging was paused and turned back on by
itself. If the alert was already dismissed, no note is left.

## Recovery

Two actions are available to the user:

1. **Re-enable charging** — Toggle the charging switch in the Settings UI (the
   alert banner has an "Open Settings" button). This sets `charging_enabled`
   back to `"true"` and the controller loop resumes on its next cycle.
   `ConfigService.setCharging()` also clears `charging_disabled_reason`,
   `charging_resume_at` and `system_alert`, so the banner goes away and
   reminders stop. Turning charging off during a pause ends the pause too.

2. **Dismiss the alert banner** — Click "Dismiss" on the red alert banner shown
   at the top of the Dashboard. This calls
   `trpc.config.dismissSystemAlert.useMutation()` which clears the
   `system_alert` config value via `ConfigService`. The banner disappears.

Dismissing the banner does not re-enable charging. Reminders keep going until
charging is re-enabled.

## Dashboard alert banner

When `system_alert` is set, the Dashboard shows a red-accented card at the very
top (above the energy overview) with:

- An alert triangle icon
- The alert message and a "Safety Alert" heading
- An "Open Settings" button that goes to the Settings page
- A "Dismiss" button

The Dashboard polls for the alert every 30 seconds via
`trpc.config.systemAlert.useQuery`.

## Reminders

While `charging_disabled_reason` is `"safety_trip"` and no pause is set,
`NotificationService` adds this line to every notification except the
`safety_trip` one:

> Charging is still disabled after a safety trip. Re-enable it in Settings.

Charging is off, so the controller sends no start/stop messages. Reminders ride
on the messages that still go out: plug/unplug, car asleep, arrived home and
energy errors.

## Start limit

The controller holds itself to **2 starts in 61 minutes** per vehicle
(`START_LIMIT` in `shared/engine/StartLimit.ts`). Two starts make at most three
transitions, so the controller's own solar cycling never trips the overseer;
only something fighting it can, such as the car or another app starting and
stopping the charge. The extra minute covers the gap between a decision and its
log timestamp.

A start past the limit becomes `none` with reason `cooldown` and a detail such
as "Start limit — 2 starts in the last hour, next start in 41 min". A start
decided again before any stop (the car did not take the command) is retried and
counted once, matching how the overseer counts transitions. Charge Now is never
held back. The count lives in the engine's memory; after a restart the
controller reads the last hour's starts and stops back from `controller_logs`.

## Architecture

The overseer is fully decoupled from the charge controller:

- The **controller** writes log entries to `controller_logs` as part of its
  normal operation
- The **overseer** reads those log entries on its own schedule
- They share no in-memory state
- The overseer's only side effects are writing config values and sending a
  notification

This means the overseer would still catch oscillation even if the controller was
restarted during an oscillation event, since it reads from persisted logs.

## Constants

| Constant            | Value         | Description                                   |
| ------------------- | ------------- | --------------------------------------------- |
| `CHECK_INTERVAL_MS` | `60000` (60s) | How often the overseer runs its check         |
| `WINDOW_MINUTES`    | `60`          | Rolling window to look back for state changes |
| `MAX_TRANSITIONS`   | `3`           | Maximum allowed transitions before tripping   |
| `PAUSE_MINUTES`     | `60`          | How long the first trip of a day pauses for   |
