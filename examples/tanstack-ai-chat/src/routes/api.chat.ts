import { createFileRoute } from "@tanstack/react-router";
import { joinChat, postChat } from "../server/chat";

export const Route = createFileRoute("/api/chat")({
	server: {
		handlers: {
			POST: ({ request }) => postChat(request),
			GET: ({ request }) => joinChat(request),
		},
	},
});
