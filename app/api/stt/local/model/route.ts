/** POST starts the explicit model download; DELETE cancels or removes it. */
import { localSttDownloadResponse, localSttRemoveResponse, mutation } from "@/src/server";

export const dynamic = "force-dynamic";

export const POST = mutation(() => localSttDownloadResponse());
export const DELETE = mutation(() => localSttRemoveResponse());
