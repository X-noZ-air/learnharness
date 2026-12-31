import { communityPluginCatalog, mutation } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
	return communityPluginCatalog.updateSettings((await context.params).id, request);
}
export const PUT = mutation(async (request: Request, context: { params: Promise<{ id: string }> }) =>
	communityPluginCatalog.setAutomaticUpdates((await context.params).id, request));
export const POST = mutation(async (request: Request, context: { params: Promise<{ id: string }> }) =>
	communityPluginCatalog.stageUpdate((await context.params).id, request));
