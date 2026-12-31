import { communityPluginCatalog, mutation } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
	return communityPluginCatalog.readme((await context.params).id, request);
}
export const POST = mutation(async (request: Request, context: { params: Promise<{ id: string }> }) =>
	communityPluginCatalog.install((await context.params).id, request));
export const DELETE = mutation(async (request: Request, context: { params: Promise<{ id: string }> }) =>
	communityPluginCatalog.uninstall((await context.params).id, request));
