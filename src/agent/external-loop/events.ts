import { randomUUID } from "node:crypto";

/** Draft MCP events extension, as spoken by OpenCode 2.4.1. The SDK 1.32.1
 * does not type these methods, so they travel as raw method strings. */
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
export const SUBSCRIPTION_META_KEY = "io.modelcontextprotocol/subscriptionId";

export const EVENTS_LIST = "events/list";
export const EVENTS_SUBSCRIBE = "events/subscribe";
export const EVENTS_UNSUBSCRIBE = "events/unsubscribe";

export const NOTIFICATION_METHODS = {
	active: "notifications/events/active",
	event: "notifications/events/event",
	heartbeat: "notifications/events/heartbeat",
	error: "notifications/events/error",
	terminated: "notifications/events/terminated",
	acknowledged: "notifications/subscriptions/acknowledged",
} as const;

export interface DraftNotification {
	readonly method: string;
	readonly params: Record<string, unknown>;
}

export interface EventSubscription {
	readonly sessionId: string;
	/** JSON-RPC id of the client's subscription request; notifications that
	 * omit it are dropped by clients that route by `_meta`. */
	readonly subscriptionId?: string;
	/** Absent means every event type; an empty list means none. */
	readonly eventNames?: readonly string[];
}

export interface SubscribeOptions {
	readonly subscriptionId?: string;
	readonly eventNames?: readonly string[];
}

export interface EventSubscriptions {
	/** A session with no options receives every event type (D9 auto-subscribe). */
	subscribe(sessionId: string, options?: SubscribeOptions): void;
	/** Drop the session entirely; it is gone, not merely unsubscribed. */
	unsubscribe(sessionId: string): void;
	/** Drop event types; no names means every type for that session. */
	unsubscribeEvents(sessionId: string, eventNames?: readonly string[]): void;
	list(): EventSubscription[];
	clear(): void;
}

export function subscriptionReceives(subscription: EventSubscription, event: string): boolean {
	return subscription.eventNames === undefined || subscription.eventNames.includes(event);
}

export function createEventSubscriptions(): EventSubscriptions {
	const bySession = new Map<string, EventSubscription>();
	return {
		subscribe(sessionId, options = {}) {
			const current = bySession.get(sessionId);
			const subscriptionId = options.subscriptionId ?? current?.subscriptionId;
			const added = (options.eventNames ?? []).filter((name) => name.length > 0);
			let eventNames = current?.eventNames;
			if (added.length > 0) {
				eventNames = [...new Set([...(eventNames ?? []), ...added])];
			}
			bySession.set(sessionId, {
				sessionId,
				...(subscriptionId === undefined ? {} : { subscriptionId }),
				...(eventNames === undefined ? {} : { eventNames }),
			});
		},
		unsubscribe(sessionId) {
			bySession.delete(sessionId);
		},
		unsubscribeEvents(sessionId, eventNames) {
			const current = bySession.get(sessionId);
			if (!current) return;
			const remaining = eventNames === undefined
				? []
				: (current.eventNames ?? []).filter((name) => !eventNames.includes(name));
			bySession.set(sessionId, {
				sessionId,
				...(current.subscriptionId === undefined ? {} : { subscriptionId: current.subscriptionId }),
				eventNames: remaining,
			});
		},
		list() {
			return [...bySession.values()];
		},
		clear() {
			bySession.clear();
		},
	};
}

export function eventsListResult(names: readonly string[]): { events: Array<{ name: string }> } {
	return { events: names.map((name) => ({ name })) };
}

function withMeta(params: Record<string, unknown>, subscriptionId: string | undefined): Record<string, unknown> {
	return subscriptionId === undefined ? params : { ...params, _meta: { [SUBSCRIPTION_META_KEY]: subscriptionId } };
}

export interface EventNotificationOptions {
	readonly eventId?: string;
	readonly timestamp?: string;
	readonly cursor?: string;
	readonly subscriptionId?: string;
}

export function eventNotification(
	name: string,
	data: unknown,
	options: EventNotificationOptions = {},
): DraftNotification {
	return {
		method: NOTIFICATION_METHODS.event,
		params: withMeta({
			eventId: options.eventId ?? randomUUID(),
			name,
			timestamp: options.timestamp ?? new Date().toISOString(),
			data: data ?? null,
			...(options.cursor === undefined ? {} : { cursor: options.cursor }),
		}, options.subscriptionId),
	};
}

export function activeNotification(options: {
	heartbeatMs: number;
	cursor?: string;
	truncated?: boolean;
	subscriptionId?: string;
}): DraftNotification {
	return {
		method: NOTIFICATION_METHODS.active,
		params: withMeta({
			heartbeatMs: options.heartbeatMs,
			...(options.cursor === undefined ? {} : { cursor: options.cursor }),
			...(options.truncated === undefined ? {} : { truncated: options.truncated }),
		}, options.subscriptionId),
	};
}

export function heartbeatNotification(options: { cursor?: string; subscriptionId?: string } = {}): DraftNotification {
	return {
		method: NOTIFICATION_METHODS.heartbeat,
		params: withMeta(
			options.cursor === undefined ? {} : { cursor: options.cursor },
			options.subscriptionId,
		),
	};
}

export function errorNotification(error: {
	code: number;
	message: string;
	data?: unknown;
}, subscriptionId?: string): DraftNotification {
	return {
		method: NOTIFICATION_METHODS.error,
		params: withMeta({ error }, subscriptionId),
	};
}

export function terminatedNotification(error: {
	code: number;
	message: string;
	data?: unknown;
}, subscriptionId?: string): DraftNotification {
	return {
		method: NOTIFICATION_METHODS.terminated,
		params: withMeta({ error }, subscriptionId),
	};
}
