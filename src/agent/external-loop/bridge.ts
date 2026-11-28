import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult, JSONRPCRequest, Result } from "@modelcontextprotocol/sdk/types.js";

import { resolveExternalLoopConfig, type ExternalLoopConfig } from "./config.ts";
import { EVENTS, type ExternalLoopBridge, type ToolHandlers } from "./contract.ts";
import {
	createEventSubscriptions,
	EVENTS_EXTENSION,
	EVENTS_LIST,
	EVENTS_SUBSCRIBE,
	EVENTS_UNSUBSCRIBE,
	eventNotification,
	eventsListResult,
	subscriptionReceives,
	type DraftNotification,
} from "./events.ts";
import { callTool, TOOL_SCHEMAS } from "./tools.ts";

/** The draft events methods are not in SDK 1.32.1's typed unions, so they
 * travel through the generic request and notification channels by raw method
 * name. The SDK reads `fallbackRequestHandler` off the instance but never
 * assigns it from its options, hence the cast. */
interface RawRequestChannel {
	fallbackRequestHandler?: (request: JSONRPCRequest, extra: { readonly sessionId?: string }) => Promise<Result>;
}

interface RawNotificationChannel {
	notification(notification: DraftNotification): Promise<void>;
}

interface Session {
	readonly server: Server;
	readonly transport: StreamableHTTPServerTransport;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref();
	});
}

function readEventNames(params: Record<string, unknown> | undefined): string[] | undefined {
	if (!params) return undefined;
	const names = params.names;
	if (Array.isArray(names)) {
		const filtered = names.filter((name): name is string => typeof name === "string" && name.length > 0);
		return filtered.length > 0 ? filtered : undefined;
	}
	const name = params.name;
	return typeof name === "string" && name.length > 0 ? [name] : undefined;
}

export async function createExternalLoopBridge(
	config: ExternalLoopConfig = resolveExternalLoopConfig(),
): Promise<ExternalLoopBridge> {
	const subscriptions = createEventSubscriptions();
	const pending: DraftNotification[] = [];
	const sessions = new Map<string, Session>();
	const token = `Bearer ${randomBytes(config.tokenBytes).toString("hex")}`;
	const expected = Buffer.from(token);
	const redact = (value: string): string => {
		const secret = token.slice("Bearer ".length);
		return value.split(token).join("[redacted]").split(secret).join("[redacted]");
	};

	let handlers: ToolHandlers | undefined;
	let closed = false;
	let replayTimer: NodeJS.Timeout | undefined;

	async function createSession(): Promise<Session> {
		const server = new Server(
			{ name: config.name, version: config.version },
			{ capabilities: { tools: {}, extensions: { [EVENTS_EXTENSION]: {} } } },
		);
		(server as unknown as RawRequestChannel).fallbackRequestHandler = async (request, extra) => {
			switch (request.method) {
				case EVENTS_LIST:
					return eventsListResult(Object.values(EVENTS));
				case EVENTS_SUBSCRIBE: {
					const sessionId = extra.sessionId;
					if (sessionId === undefined) {
						throw new McpError(ErrorCode.InvalidRequest, `${EVENTS_SUBSCRIBE} requires an MCP session`);
					}
					subscriptions.subscribe(sessionId, { eventNames: readEventNames(request.params) });
					scheduleReplay();
					return {};
				}
				case EVENTS_UNSUBSCRIBE: {
					const sessionId = extra.sessionId;
					if (sessionId === undefined) {
						throw new McpError(ErrorCode.InvalidRequest, `${EVENTS_UNSUBSCRIBE} requires an MCP session`);
					}
					subscriptions.unsubscribeEvents(sessionId, readEventNames(request.params));
					return {};
				}
				default:
					throw new McpError(ErrorCode.MethodNotFound, `Method not found: ${request.method}`);
			}
		};
		server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...TOOL_SCHEMAS] }));
		server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
			const meta = (request.params._meta ?? {}) as Record<string, unknown>;
			return callTool(handlers, request.params.name, request.params.arguments, meta);
		});

		let session!: Session;
		const transport = new StreamableHTTPServerTransport({
			sessionIdGenerator: () => randomUUID(),
			onsessioninitialized: (sessionId) => {
				sessions.set(sessionId, session);
				subscriptions.subscribe(sessionId);
			},
			onsessionclosed: (sessionId) => {
				subscriptions.unsubscribe(sessionId);
				sessions.delete(sessionId);
			},
		});
		server.oninitialized = () => scheduleReplay();
		session = { server, transport };
		await server.connect(transport);
		return session;
	}

	const send = async (session: Session, notification: DraftNotification): Promise<void> => {
		try {
			await (session.server as unknown as RawNotificationChannel).notification(notification);
		} catch (error) {
			console.error(`[${config.name}] event notification failed:`, redact(errorText(error)));
		}
	};

	const drain = (): void => {
		for (const notification of pending.splice(0, pending.length)) {
			const event = String(notification.params.name ?? "");
			for (const subscription of subscriptions.list()) {
				if (!subscriptionReceives(subscription, event)) continue;
				const session = sessions.get(subscription.sessionId);
				if (session) void send(session, notification);
			}
		}
	};

	const scheduleReplay = (): void => {
		if (closed || replayTimer !== undefined || pending.length === 0) return;
		replayTimer = setTimeout(() => {
			replayTimer = undefined;
			if (subscriptions.list().length === 0) return;
			drain();
		}, config.replayDelayMs);
		replayTimer.unref();
	};

	const httpServer = http.createServer((req: IncomingMessage, res: ServerResponse) => {
		const actual = Buffer.from(req.headers.authorization ?? "");
		if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
			res.writeHead(401).end();
			return;
		}
		const header = req.headers["mcp-session-id"];
		const sessionId = Array.isArray(header) ? header[0] : header;
		const session = sessionId === undefined ? undefined : sessions.get(sessionId);
		if (!session && req.method !== "POST") {
			res.writeHead(400).end("Missing mcp-session-id");
			return;
		}
		void (async () => {
			const target = session ?? await createSession();
			await target.transport.handleRequest(req, res);
		})().catch((error: unknown) => {
			console.error(`[${config.name}] request failed:`, redact(errorText(error)));
			if (!res.headersSent) res.writeHead(500);
			res.end();
		});
	});
	await new Promise<void>((resolve, reject) => {
		const onError = (error: Error) => reject(error);
		httpServer.once("error", onError);
		httpServer.listen(config.port, config.host, () => {
			httpServer.removeListener("error", onError);
			resolve();
		});
	});
	const port = (httpServer.address() as AddressInfo).port;

	return {
		mcpServer: {
			type: "http",
			name: config.name,
			url: `http://${config.host}:${port}/mcp`,
			headers: [{ name: "Authorization", value: token }],
		},
		emit(event, payload) {
			if (closed) return;
			const targets = subscriptions.list().filter((sub) => subscriptionReceives(sub, event));
			if (targets.length === 0) {
				pending.push(eventNotification(event, payload));
				if (pending.length > config.pendingLimit) pending.shift();
				scheduleReplay();
				return;
			}
			for (const subscription of targets) {
				const session = sessions.get(subscription.sessionId);
				if (!session) continue;
				void send(session, eventNotification(event, payload,
					subscription.subscriptionId === undefined ? {} : { subscriptionId: subscription.subscriptionId }));
			}
		},
		setHandlers(next) {
			handlers = next;
		},
		async close() {
			if (closed) return;
			closed = true;
			if (replayTimer) clearTimeout(replayTimer);
			subscriptions.clear();
			pending.length = 0;
			for (const session of sessions.values()) {
				try { await session.server.close(); }
				catch (error) { console.error(`[${config.name}] session close failed:`, redact(errorText(error))); }
			}
			sessions.clear();
			httpServer.closeAllConnections();
			await new Promise<void>((resolve) => httpServer.close(() => resolve()));
		},
	};
}
