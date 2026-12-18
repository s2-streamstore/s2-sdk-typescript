import { threadConnection } from "@s2-dev/resumable-stream/tanstack-ai/client";
import type { UIMessage } from "@tanstack/ai-react";
import { useChat } from "@tanstack/ai-react";
import { createFileRoute } from "@tanstack/react-router";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";

export const Route = createFileRoute("/")({
	component: ChatRoute,
});

function renderMessageText(message: UIMessage): string {
	return message.parts
		.map((part) => (part.type === "text" ? part.content : ""))
		.join("");
}

function ChatRoute() {
	// The thread id lives in the URL, so a reload or a second tab opens the
	// same chat. It is read after mount because the page also renders on the
	// server.
	const [threadId, setThreadId] = useState<string | null>(null);
	useEffect(() => {
		const url = new URL(window.location.href);
		let id = url.searchParams.get("chat");
		if (!id) {
			id = crypto.randomUUID();
			url.searchParams.set("chat", id);
			window.history.replaceState(null, "", url);
		}
		setThreadId(id);
	}, []);

	if (threadId === null) return null;
	return <Chat key={threadId} threadId={threadId} />;
}

function Chat({ threadId }: { threadId: string }) {
	// Follows the thread in S2: the whole conversation on open, then every run
	// from any tab, live. Sending and Stop go through TanStack's own routes.
	const connection = useMemo(
		() =>
			threadConnection("/api/chat", {
				threadId,
				threadUrl: "/api/chat/thread",
				cancelUrl: "/api/chat/cancel",
				fromStart: true,
			}),
		[threadId],
	);
	const { messages, sendMessage, isLoading, stop, connectionStatus } = useChat({
		connection,
		threadId,
		live: true,
	});
	// Send once the transcript has arrived, so the request carries the history.
	const busy = isLoading || connectionStatus !== "connected";
	const [input, setInput] = useState("");
	const end = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		end.current?.scrollIntoView({ block: "end" });
	}, [messages]);

	function onSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const content = input.trim();
		if (!content || busy) return;
		setInput("");
		void sendMessage(content);
	}

	const status = isLoading ? "streaming" : "idle";
	return (
		<main className="chat-shell">
			<header className="topbar">
				<div className="brand">
					<span className="brand-mark">S2</span>
					<div>
						<h1>TanStack AI Chat</h1>
						<p>{`chat=${threadId}`}</p>
					</div>
				</div>
				<div className="actions">
					{isLoading ? (
						<button type="button" onClick={() => stop()}>
							Stop
						</button>
					) : null}
					<span className={`status ${status}`}>{status}</span>
				</div>
			</header>

			<section className="messages" aria-live="polite">
				{messages.length === 0 ? (
					<div className="empty-state">
						<h2>New chat</h2>
					</div>
				) : (
					messages.map((message) => (
						<article
							className={`message ${message.role}${
								isLoading && message === messages.at(-1) ? " streaming" : ""
							}`}
							key={message.id}
						>
							<div className="message-label">{message.role}</div>
							<div className="message-body">{renderMessageText(message)}</div>
						</article>
					))
				)}
				<div ref={end} />
			</section>

			<form className="composer" onSubmit={onSubmit}>
				<input
					aria-label="Message"
					autoComplete="off"
					disabled={busy}
					onChange={(event) => setInput(event.target.value)}
					placeholder="Message"
					value={input}
				/>
				<button type="submit" disabled={busy || !input.trim()}>
					Send
				</button>
			</form>
		</main>
	);
}
