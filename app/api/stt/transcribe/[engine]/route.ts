import { batchTranscriptionPost, mutation } from "@/src/server";

export const dynamic = "force-dynamic";

export const POST = mutation(async (request: Request, ctx: { params: Promise<{ engine: string }> }) =>
	batchTranscriptionPost(request, (await ctx.params).engine), "upload");
