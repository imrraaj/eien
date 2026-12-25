import { defineDoc, defineTask, defineTool } from "@earendil-works/pi-durable";
import type { ConversationId, TaskId, Tx } from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { localTime } from "@eien/core";
import { Result, TaggedError } from "better-result";
import { Cron } from "croner";
import { formatSchedules, parseDelay } from "./schedule-text.ts";
import type { ScheduleInfo } from "./schedule-text.ts";
import { fromResult, toolResult } from "./tool-result.ts";

const MAX_DELAY_MS = 30 * 86_400_000;
const MIN_REPEAT_MS = 10_000;
const MAX_REPEAT_MS = 365 * 86_400_000;
const HOUR_MS = 3_600_000;

type ScheduleInput = { name: string; prompt: string; at: number; everyMs?: number; cron?: string };
/** `asked`: when the newest prompt it put into the chat was due. */
type ScheduleState = { phase: "wait"; at: number; asked?: number } | { phase: "deliver"; at: number; asked?: number };
type ScheduleEntry = { taskId: TaskId; prompt: string; everyMs?: number; cron?: string; nextAt: number };

/** Named schedules in a conversation, so they can be listed and cancelled. */
export const Schedules = defineDoc<{ items: Record<string, ScheduleEntry> }>({
    checkpointWhen: () => false,
    kind: "eien.schedules",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: {} }),
});

/** The first repeat of `due` that is still ahead of `now`, on the schedule's own rhythm. */
export function nextOccurrence(due: number, everyMs: number, now: number): number {
    return due + everyMs * Math.max(1, Math.floor((now - due) / everyMs) + 1);
}

/** The first time `pattern` matches after `after`; undefined when it never does again. Throws on a bad pattern. */
export function nextCron(pattern: string, after: number, timeZone?: string): number | undefined {
    return new Cron(pattern, { mode: "5-part", timezone: timeZone }).nextRun(new Date(after))?.getTime();
}

/** A date and time on the user's clock, such as "2026-12-25 17:00". */
const LOCAL_TIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})$/;

export function scheduleInfos(items: Readonly<Record<string, ScheduleEntry>>): Array<ScheduleInfo> {
    return Object.entries(items).map(([name, { taskId: _, ...item }]) => ({ name, ...item }));
}

/** The model's schedule request does not make sense: bad delay, missing prompt, taken name. */
export class ScheduleRejected extends TaggedError("ScheduleRejected")<{ message: string }> {}

export interface ScheduleRequest {
    name: string;
    prompt?: string;
    delay?: string;
    at?: string;
    every?: string;
    cron?: string;
}

export interface SchedulePlan {
    prompt: string;
    /** When it runs first. */
    at: number;
    everyMs?: number;
    cron?: string;
}

/** The clock a request is read against: "17:00" means that time in `timeZone`. */
export interface ScheduleClock {
    now: number;
    timeZone?: string;
}

/** Validate an add request against the names already taken. Pure, so it is tested on its own. */
export function planSchedule(
    request: ScheduleRequest,
    taken: ReadonlySet<string>,
    { now, timeZone }: ScheduleClock,
): Result<SchedulePlan, ScheduleRejected> {
    const reject = (message: string) => Result.err(new ScheduleRejected({ message }));
    /** When a cron pattern or a local date matches next; undefined for one that is invalid or never does. */
    const matches = (pattern: string, after = now) =>
        Result.try(() => nextCron(pattern, after, timeZone)).match({ ok: (at) => at, err: () => undefined });
    /** The same, but also in the second pass of the hour that repeats when the clocks go back. */
    const upcoming = (date: string) => {
        const first = matches(date) ?? matches(date, now - HOUR_MS);
        if (first === undefined || first > now) {
            return first;
        }
        const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
        const again = first + HOUR_MS;
        return again > now && localTime(again, zone) === localTime(first, zone) ? again : undefined;
    };
    const { name, prompt } = request;

    if (!prompt?.trim()) {
        return reject("add needs a prompt.");
    }
    if (taken.has(name)) {
        return reject(`"${name}" already exists; cancel it first or pick another name.`);
    }
    if ([request.delay, request.at, request.cron].filter((each) => each !== undefined).length !== 1) {
        return reject("add needs exactly one of delay, at, or cron.");
    }

    if (request.cron !== undefined) {
        if (request.every !== undefined) {
            return reject("cron already repeats; leave out every.");
        }
        const cron = request.cron.trim();
        const at = matches(cron);
        return at === undefined
            ? reject(
                  `invalid cron "${cron}"; use 5 fields that match some day, e.g. "0 9 * * 1-5" for weekdays at 9:00`,
              )
            : Result.ok({ prompt, at, cron });
    }

    const everyMs = request.every === undefined ? undefined : parseDelay(request.every);
    if (request.every !== undefined && everyMs === undefined) {
        return reject(`invalid repeat "${request.every}"; use e.g. 15m, 1h`);
    }
    if (everyMs !== undefined && everyMs < MIN_REPEAT_MS) {
        return reject("a repeating schedule must be at least 10s apart");
    }
    if (everyMs !== undefined && everyMs > MAX_REPEAT_MS) {
        return reject("a repeating schedule must be at most 365 days apart");
    }

    if (request.at !== undefined) {
        const [, day, time] = LOCAL_TIME.exec(request.at.trim()) ?? [];
        const at = day === undefined || time === undefined ? undefined : upcoming(`${day}T${time}:00`);
        return at === undefined
            ? reject(`"${request.at}" is not a time still to come; use "YYYY-MM-DD HH:MM" on the user's clock`)
            : Result.ok({ prompt, at, everyMs });
    }

    const delayMs = parseDelay(request.delay ?? "");
    if (delayMs === undefined) {
        return reject(`invalid delay "${request.delay ?? ""}"; use e.g. 30s, 2m, 1h`);
    }
    if (delayMs > MAX_DELAY_MS) {
        return reject("delay is too long (max 30 days); use at for a later date");
    }
    return Result.ok({ prompt, at: now + delayMs, everyMs });
}

/** Cancel a schedule in the caller's commit. False when there is none by that name. */
export async function removeSchedule(tx: Tx, conversationId: ConversationId, name: string): Promise<boolean> {
    const doc = await tx.doc(Schedules, conversationId);
    if (!Object.hasOwn(doc.items, name)) {
        return false;
    }
    delete doc.items[name];
    return true;
}

/** The schedule tool and the durable task behind it. With a time zone, each firing tells the model the time. */
export function createScheduler(timeZone?: string) {
    /** Marks a prompt as the timer's, so the model does not take it for something the user just said. */
    const heading = (name: string, now: number) =>
        `[scheduled task "${name}"${timeZone ? `, now: ${localTime(now, timeZone)}` : ""}]`;

    /**
     * Durable reminder: sleep, put the prompt back into the conversation, and, for a
     * repeating schedule, sleep again. Cancelling only deletes the doc entry: a task
     * that wakes and finds none ends itself, and a stored sleep costs nothing meanwhile.
     */
    const Schedule = defineTask<ScheduleInput, ScheduleState, null>({
        name: "eien.schedule",
        version: 1,
        initial: (input) => ({ phase: "wait", at: input.at }),
        phases: {
            wait: ({ state: { checkpoint } }, runtime, context) =>
                runtime.sleepUntil(checkpoint.at, { ...checkpoint, phase: "deliver" }, context),

            deliver: async (task, runtime, context) => {
                const { at: due, asked } = task.state.checkpoint;
                const requestAt = (time: number) => `schedule:${runtime.taskId}:${time}`;
                const { name, prompt, everyMs, cron } = task.input;

                // A cancelled schedule's name may be reused; only the entry this task created counts.
                const live = (await runtime.snapshot(Schedules, runtime.conversationId, context))?.items[name];
                let waiting = false;
                await runtime.commit(async (tx) => {
                    const previous =
                        asked === undefined
                            ? undefined
                            : await tx.submissionByRequest(runtime.conversationId, requestAt(asked));
                    waiting = previous?.status === "queued" || previous?.status === "placed";
                    return undefined;
                }, context);
                // Firings of a schedule that comes round faster than it is answered must not pile up.
                const fires = live?.taskId === runtime.taskId && !waiting;
                if (fires) {
                    const main = await runtime.conversation(runtime.conversationId, context);
                    await main?.submit(
                        {
                            type: "input",
                            content: `${heading(name, runtime.now())}\n\n${prompt}`,
                            whenBusy: "followUp",
                            requestId: requestAt(due),
                        },
                        context,
                    );
                }

                // Skip repeats missed while the process was down instead of firing them all.
                const now = Math.max(due, runtime.now());
                const next =
                    cron === undefined ? everyMs && nextOccurrence(due, everyMs, now) : nextCron(cron, now, timeZone);
                await runtime.commit(async (tx) => {
                    const doc = await tx.doc(Schedules, runtime.conversationId);
                    const current = doc.items[name];
                    if (current?.taskId !== runtime.taskId) {
                        return { status: "terminal", outcome: { status: "aborted" } };
                    }
                    if (next === undefined) {
                        delete doc.items[name];
                        return { status: "terminal", outcome: { status: "completed", result: null } };
                    }
                    current.nextAt = next;
                    const newest = fires ? due : asked;
                    return {
                        status: "running",
                        checkpoint: { phase: "wait", at: next, ...(newest === undefined ? null : { asked: newest }) },
                    };
                }, context);
            },
        },
        abort: (_task, runtime, context) =>
            runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
    });

    const scheduleTool = defineTool({
        name: "schedule",
        description:
            'Durable timers for this chat. action=add (default) runs the prompt later. Say when with exactly one of: delay ("30s", "2m", "1h"), at ("2026-12-25 17:00"), or cron (5 fields, "0 9 * * 1-5" is weekdays at 9:00) for a repeating time of day. at and cron are on the user\'s clock. every ("15m") repeats a delay or at by a fixed interval. action=cancel stops one by name, action=list shows them. Survives restarts.',
        parameters: obj({
            action: opt(oneOf(["add", "list", "cancel"])),
            name: opt(str()),
            delay: opt(str()),
            at: opt(str()),
            every: opt(str()),
            cron: opt(str()),
            prompt: opt(str()),
        }),
        execute: async (args, api, callContext) => {
            const action = args.action ?? "add";
            const items = (await api.snapshot(Schedules, api.conversationId, callContext))?.items ?? {};
            if (action === "list") {
                return toolResult(formatSchedules(scheduleInfos(items), api.now(), timeZone));
            }

            const name = args.name?.trim();
            if (!name) {
                return toolResult(`${action} needs a name.`, true);
            }

            if (action === "cancel") {
                const removed = await api.commit((tx) => removeSchedule(tx, api.conversationId, name), callContext);
                return removed ? toolResult(`Cancelled ${name}.`) : toolResult(`No schedule named ${name}.`, true);
            }

            const planned = planSchedule({ ...args, name }, new Set(Object.keys(items)), { now: api.now(), timeZone });
            if (planned.isErr()) {
                return fromResult(planned);
            }
            const { prompt, at, everyMs, cron } = planned.value;
            // Stored values are strict JSON, where a present but undefined field is an error.
            const repeat = {
                ...(everyMs === undefined ? null : { everyMs }),
                ...(cron === undefined ? null : { cron }),
            };

            await api.commit(async (tx) => {
                const doc = await tx.doc(Schedules, api.conversationId);
                // A concurrent add of the same name: refuse rather than orphan a sleeping task.
                if (Object.hasOwn(doc.items, name)) {
                    throw new Error(`schedule "${name}" already exists`);
                }
                const taskId = await tx.createTask(
                    Schedule,
                    { name, prompt, at, ...repeat },
                    { ownership: { kind: "conversation" }, background: true },
                );
                doc.items[name] = { taskId, prompt, ...repeat, nextAt: at };
            }, callContext);

            const info = { name, prompt, everyMs, cron, nextAt: at };
            return toolResult(`Scheduled ${formatSchedules([info], api.now(), timeZone)}`);
        },
    });

    return { task: Schedule, tool: scheduleTool };
}
