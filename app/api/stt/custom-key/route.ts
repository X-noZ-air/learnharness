import { customSttKeyGet, customSttKeyMutation, mutation } from "@/src/server";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
	return customSttKeyGet(request);
}

export const PUT = mutation(customSttKeyMutation);
export const DELETE = mutation(customSttKeyMutation);
