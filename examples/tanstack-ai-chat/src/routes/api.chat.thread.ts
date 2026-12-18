import { createFileRoute } from "@tanstack/react-router";
import { followThread } from "../server/chat";

export const Route = createFileRoute("/api/chat/thread")({
	server: {
		handlers: {
			GET: ({ request }) => followThread(request),
		},
	},
});
