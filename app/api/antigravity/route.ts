import { antigravityInstallationResponse } from "@/src/server";

/** Check the CLI and advertised models without making an inference request. */
export async function GET(request: Request) {
	return antigravityInstallationResponse(request);
}
