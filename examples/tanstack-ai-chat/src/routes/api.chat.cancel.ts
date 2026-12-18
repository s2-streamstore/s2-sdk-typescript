import { createFileRoute } from "@tanstack/react-router";
import { cancelChat } from "../server/chat";

export const Route = createFileRoute("/api/chat/cancel")({
	server: {
		handlers: {
			POST: ({ request }) => cancelChat(request),
		},
	},
});
