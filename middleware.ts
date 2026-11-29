import { type NextRequest } from "next/server";
import { updateSession } from "@/utils/supabase/middleware";

export async function middleware(request: NextRequest) {
  return await updateSession(request);
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * Note: Image assets (png, jpg, svg, etc.) are matched so tenant subdomains
     * can rewrite them to /site/[slug]/[...subpath] cleanly.
     */
    "/((?!_next/static|_next/image|favicon.ico).*)",
  ],
};
