import type { NormalizedTriggerEvent, StateStore } from "@deepagentsdk/factory-protocol";
import type { CompiledFactory } from "@deepagentsdk/factory-spec";

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  allowSevenAsZero = false,
): Set<number> {
  const result = new Set<number>();
  const parts = field.split(",");

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) throw new Error(`Empty cron segment in '${field}'`);

    const [rangeSpec, stepStr] = part.split("/");
    const step = stepStr !== undefined ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step '${stepStr}' in '${field}'`);
    }

    let start: number;
    let end: number;

    if (rangeSpec === "*") {
      start = min;
      end = max;
    } else if (rangeSpec!.includes("-")) {
      const [sStr, eStr] = rangeSpec!.split("-");
      start = Number(sStr);
      end = Number(eStr);
    } else {
      start = Number(rangeSpec);
      end = stepStr !== undefined ? max : start;
    }

    const upperBound = allowSevenAsZero ? 7 : max;
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < min ||
      end > upperBound ||
      start > end
    ) {
      throw new Error(`Invalid cron range '${part}' (allowed ${min}..${upperBound})`);
    }

    for (let v = start; v <= end; v += step) {
      result.add(allowSevenAsZero && v === 7 ? 0 : v);
    }
  }

  return result;
}

export function parseCronExpression(expr: string): ParsedCron {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Expected 5-field UTC cron expression, got '${expr}'`);
  }
  return {
    minutes: parseCronField(fields[0]!, 0, 59),
    hours: parseCronField(fields[1]!, 0, 23),
    daysOfMonth: parseCronField(fields[2]!, 1, 31),
    months: parseCronField(fields[3]!, 1, 12),
    daysOfWeek: parseCronField(fields[4]!, 0, 6, true),
  };
}

/**
 * Evaluates a 5-field cron expression strictly in UTC per Open Factory Spec v0.2.0.
 */
export function matchesCron(expr: string, dateUtc: Date): boolean {
  const parsed = parseCronExpression(expr);
  return (
    parsed.minutes.has(dateUtc.getUTCMinutes()) &&
    parsed.hours.has(dateUtc.getUTCHours()) &&
    parsed.daysOfMonth.has(dateUtc.getUTCDate()) &&
    parsed.months.has(dateUtc.getUTCMonth() + 1) &&
    parsed.daysOfWeek.has(dateUtc.getUTCDay())
  );
}

export function formatUtcMinuteKey(dateUtc: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${dateUtc.getUTCFullYear()}-${pad(dateUtc.getUTCMonth() + 1)}-${pad(
    dateUtc.getUTCDate(),
  )}T${pad(dateUtc.getUTCHours())}:${pad(dateUtc.getUTCMinutes())}Z`;
}

export interface CronSchedulerOptions {
  /** The server's current factory, which can change while it runs. */
  getFactory: () => CompiledFactory;
  stateStore: StateStore;
  onTrigger: (event: NormalizedTriggerEvent) => Promise<void>;
}

export class CronScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: CronSchedulerOptions) {}

  async tick(nowUtc: Date = new Date()): Promise<NormalizedTriggerEvent[]> {
    const minuteKey = formatUtcMinuteKey(nowUtc);
    const fired: NormalizedTriggerEvent[] = [];

    for (const automation of Object.values(this.options.getFactory().automations)) {
      if (!automation.enabled) continue;
      for (let i = 0; i < automation.triggers.length; i++) {
        const trigger = automation.triggers[i]!;
        if (trigger.provider !== "schedule" || trigger.event !== "cron_fired" || !trigger.schedule) {
          continue;
        }
        if (!matchesCron(trigger.schedule.cron, nowUtc)) continue;

        const scheduleName = trigger.schedule.name ?? `schedule-${i}`;
        const deliveryId = `${automation.name}:${scheduleName}:${minuteKey}`;
        const isFresh = await this.options.stateStore.recordWebhookDelivery(
          "schedule",
          deliveryId,
        );
        if (!isFresh) continue;

        const event: NormalizedTriggerEvent = {
          provider: "schedule",
          event: "cron_fired",
          deliveryId,
          payload: {
            automation: automation.name,
            scheduleName,
            cron: trigger.schedule.cron,
            firedAtUtc: minuteKey,
          },
        };
        await this.options.onTrigger(event);
        fired.push(event);
      }
    }

    return fired;
  }

  start(intervalMs = 30_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => {
        // Errors are logged via event bus inside dispatcher
      });
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
