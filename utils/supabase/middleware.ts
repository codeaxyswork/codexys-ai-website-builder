import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { resolveServerPostAuthRedirect } from "@/lib/auth-redirect";

export async function updateSession(request: NextRequest) {
  // Fast-path: Skip auth session overhead for static asset files on both main platform & tenant subdomains
  const earlyPathname = request.nextUrl.pathname;
  const isStaticAssetExt = /\.(?:css|js|mjs|svg|png|jpg|jpeg|gif|webp|ico|woff|woff2|ttf|otf|eot|json|map|pdf)$/i.test(earlyPathname);
  if (isStaticAssetExt && !earlyPathname.startsWith("/_next") && !earlyPathname.startsWith("/api") && !earlyPathname.startsWith("/site")) {
    const rawHost = (request.headers.get("x-forwarded-host") || request.headers.get("host") || "")
      .split(":")[0]
      .toLowerCase()
      .trim();
    const rawAppDom = (
      process.env.APP_DOMAIN ||
      process.env.NEXT_PUBLIC_APP_DOMAIN ||
      "codeaxys.com"
    ).toLowerCase().trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
    const baseDom = (rawAppDom && !rawAppDom.includes("localhost") && !rawAppDom.includes("vercel.app")) ? rawAppDom : "codeaxys.com";
    const isMainHost =
      !rawHost ||
      rawHost === baseDom ||
      rawHost === `www.${baseDom}` ||
      rawHost === "codeaxys.com" ||
      rawHost === "www.codeaxys.com" ||
      rawHost.endsWith(".vercel.app") ||
      rawHost === "localhost" ||
      rawHost === "127.0.0.1";
    const testSubdomain = request.headers.get("x-test-subdomain") || request.nextUrl.searchParams.get("__test_subdomain");
    if (isMainHost && !testSubdomain) {
      return NextResponse.next();
    }

    // Tenant subdomain or custom domain static asset: rewrite directly without Supabase auth roundtrip
    let targetSlug = testSubdomain ? testSubdomain.toLowerCase().trim() : rawHost;
    if (!testSubdomain && (rawHost.endsWith(`.${baseDom}`) || rawHost.endsWith(".codeaxys.com"))) {
      const matchedDom = rawHost.endsWith(`.${baseDom}`) ? baseDom : "codeaxys.com";
      const sub = rawHost.slice(0, -(matchedDom.length + 1)).trim();
      if (sub && sub !== "www" && sub !== "app" && sub !== "api" && sub !== "admin") {
        targetSlug = sub;
      }
    }

    if (targetSlug) {
      const requestHeaders = new Headers(request.headers);
      requestHeaders.set("x-codeaxys-internal-rewrite", "true");
      requestHeaders.set("x-codeaxys-tenant-host", testSubdomain ? `${targetSlug}.codeaxys.com` : rawHost);

      const url = request.nextUrl.clone();
      url.pathname = `/site/${targetSlug}${earlyPathname}`;
      return NextResponse.rewrite(url, {
        request: {
          headers: requestHeaders,
        },
      });
    }
  }

  let supabaseResponse = NextResponse.next({
    request,
  });

  const supabaseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const supabaseAnonKey = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "")
    .trim()
    .replace(/^["'\s]+|["'\s]+$/g, "");

  if (!supabaseUrl || !supabaseUrl.startsWith("http") || !supabaseAnonKey || supabaseAnonKey.length < 10) {
    console.error("[Middleware] Supabase environment configuration is missing or invalid. Request halted closed.");
    return new NextResponse(
      JSON.stringify({
        error: "SERVER_CONFIGURATION_ERROR",
        message: "Supabase environment configuration is missing or invalid.",
      }),
      { status: 500, headers: { "content-type": "application/json" } }
    );
  }

  const applyResponseCookies = (targetRes: NextResponse) => {
    supabaseResponse.cookies.getAll().forEach((cookie) => {
      targetRes.cookies.set(cookie.name, cookie.value, cookie);
    });
    return targetRes;
  };

  try {
    const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          const rawDomain = (
            process.env.APP_DOMAIN ||
            process.env.NEXT_PUBLIC_APP_DOMAIN ||
            ""
          ).toLowerCase().trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");

          const isLocal =
            !rawDomain ||
            rawDomain.includes("localhost") ||
            rawDomain.includes("127.0.0.1");

          const cookieDomain = isLocal ? undefined : `.${rawDomain.replace(/^\./, "")}`;

          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          supabaseResponse = NextResponse.next({
            request,
          });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, {
              ...options,
              ...(cookieDomain ? { domain: cookieDomain } : {}),
            })
          );
        },
      },
    });

    const hasAuthCookie = request.cookies.getAll().some((c) => c.name.startsWith("sb-"));
    let user: import("@supabase/supabase-js").User | null = null;
    if (hasAuthCookie) {
      try {
        const { data } = await supabase.auth.getUser();
        user = data?.user || null;
      } catch {
        // Ignore user fetch errors in middleware
      }
    }

    const pathname = request.nextUrl.pathname;

    // Domain Host Routing Check
    const rawAppDomain = (
      process.env.APP_DOMAIN ||
      process.env.NEXT_PUBLIC_APP_DOMAIN ||
      "codeaxys.com"
    ).toLowerCase().trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");

    const baseDomain = (rawAppDomain && !rawAppDomain.includes("localhost") && !rawAppDomain.includes("vercel.app")) ? rawAppDomain : "codeaxys.com";

    const host = request.headers.get("x-forwarded-host") || request.headers.get("host");
    const cleanHost = host ? host.split(":")[0].toLowerCase().trim() : "";

    // Canonical Host Redirect: enforce apex domain codeaxys.com (308 Permanent Redirect)
    const isWwwHost = cleanHost === "www.codeaxys.com" || (baseDomain !== "localhost" && cleanHost === `www.${baseDomain}`);
    if (isWwwHost && !cleanHost.includes("localhost") && !cleanHost.includes("127.0.0.1")) {
      const canonicalUrl = request.nextUrl.clone();
      canonicalUrl.host = baseDomain;
      if (request.headers.get("x-forwarded-proto") === "https" || !cleanHost.includes("localhost")) {
        canonicalUrl.protocol = "https:";
      }
      return applyResponseCookies(NextResponse.redirect(canonicalUrl, 308));
    }

    // Ignore static assets, system routes, and API routes
    const isSaaSPath =
      pathname.startsWith("/_next") ||
      pathname.startsWith("/api") ||
      pathname.startsWith("/auth") ||
      pathname.startsWith("/dashboard") ||
      pathname.startsWith("/login") ||
      pathname.startsWith("/signup") ||
      pathname.startsWith("/sitemap") ||
      pathname.startsWith("/robots") ||
      pathname.startsWith("/privacy-policy") ||
      pathname.startsWith("/pricing") ||
      pathname.startsWith("/features") ||
      pathname.startsWith("/media") ||
      pathname.startsWith("/admin") ||
      pathname.startsWith("/llms") ||
      pathname.startsWith("/maintenance");

    const isMainDomain =
      !cleanHost ||
      cleanHost === baseDomain ||
      cleanHost === `www.${baseDomain}` ||
      cleanHost === "codeaxys.com" ||
      cleanHost === "www.codeaxys.com" ||
      cleanHost.endsWith(".vercel.app") ||
      cleanHost === "localhost" ||
      cleanHost === "127.0.0.1";

    // Direct /site/{slug} leak guard on tenant hosts: redirect 308 to clean public path
    if (!isMainDomain && pathname.startsWith("/site")) {
      const remainder = pathname.substring(5).replace(/^\/+/, ""); // strip "/site"
      const parts = remainder.split("/").filter(Boolean);
      const url = request.nextUrl.clone();
      if (parts.length > 1) {
        parts.shift(); // remove slug
        url.pathname = `/${parts.join("/")}`;
      } else {
        url.pathname = "/";
      }
      return applyResponseCookies(NextResponse.redirect(url, 308));
    }

    // Local Testing Hook: allow simulating subdomain resolution via header or query parameter
    const testSubdomain = request.headers.get("x-test-subdomain") || request.nextUrl.searchParams.get("__test_subdomain");

    if (testSubdomain && !isSaaSPath) {
      const cleanTestSlug = testSubdomain.toLowerCase().trim();
      const requestHeaders = new Headers(request.headers);
      requestHeaders.set("x-codeaxys-internal-rewrite", "true");
      requestHeaders.set("x-codeaxys-tenant-host", `${cleanTestSlug}.codeaxys.com`);

      const url = request.nextUrl.clone();
      const targetSubpath = pathname === "/" ? "" : pathname;
      url.pathname = `/site/${cleanTestSlug}${targetSubpath}`;
      return applyResponseCookies(
        NextResponse.rewrite(url, {
          request: {
            headers: requestHeaders,
          },
        })
      );
    }

    if (cleanHost && !isMainDomain && !isSaaSPath) {
      let targetSlug = cleanHost;

      // Platform Subdomain Check: e.g. brand.codeaxys.com -> extract "brand"
      if (cleanHost.endsWith(`.${baseDomain}`) || cleanHost.endsWith(".codeaxys.com")) {
        const matchedDomain = cleanHost.endsWith(`.${baseDomain}`) ? baseDomain : "codeaxys.com";
        const sub = cleanHost.slice(0, -(matchedDomain.length + 1)).trim();
        if (sub && sub !== "www" && sub !== "app" && sub !== "api" && sub !== "admin") {
          targetSlug = sub;
        }
      }

      const requestHeaders = new Headers(request.headers);
      requestHeaders.set("x-codeaxys-internal-rewrite", "true");
      requestHeaders.set("x-codeaxys-tenant-host", cleanHost);

      const url = request.nextUrl.clone();
      const targetSubpath = pathname === "/" ? "" : pathname;
      url.pathname = `/site/${targetSlug}${targetSubpath}`;
      return applyResponseCookies(
        NextResponse.rewrite(url, {
          request: {
            headers: requestHeaders,
          },
        })
      );
    }

    // Protect /admin routes: require authentication
    if (!user && pathname.startsWith("/admin")) {
      const url = request.nextUrl.clone();
      url.pathname = "/login";
      return applyResponseCookies(NextResponse.redirect(url));
    }

    // Protect /dashboard route: redirect to /login if unauthenticated
    if (!user && pathname.startsWith("/dashboard")) {
      const url = request.nextUrl.clone();
      url.pathname = "/login";
      return applyResponseCookies(NextResponse.redirect(url));
    }

    // Redirect authenticated users away from /login and /signup to /dashboard (or preserved template destination)
    if (user && (pathname.startsWith("/login") || pathname.startsWith("/signup"))) {
      const templateParam = request.nextUrl.searchParams.get("template");
      const nextParam = request.nextUrl.searchParams.get("next") || request.nextUrl.searchParams.get("redirect");
      const safeTarget = resolveServerPostAuthRedirect({
        templateParam,
        nextParam,
      });

      const url = request.nextUrl.clone();
      const targetParsed = new URL(safeTarget, request.nextUrl.origin);
      url.pathname = targetParsed.pathname;
      url.search = targetParsed.search;

      return applyResponseCookies(NextResponse.redirect(url));
    }

    // Check Platform Maintenance Mode
    const isExcludedFromMaintenance =
      pathname.startsWith("/admin") ||
      pathname.startsWith("/api/admin") ||
      pathname.startsWith("/maintenance") ||
      pathname.startsWith("/login") ||
      pathname.startsWith("/signup") ||
      pathname.startsWith("/auth") ||
      pathname.startsWith("/privacy-policy") ||
      pathname.startsWith("/_next");

    if (!isExcludedFromMaintenance) {
      try {
        const { data: setting } = await supabase
          .from("platform_settings")
          .select("setting_value")
          .eq("setting_key", "maintenance_mode")
          .maybeSingle();

        if (setting?.setting_value?.enabled) {
          let isAdminUser = false;
          if (user) {
            const { data: profile } = await supabase
              .from("profiles")
              .select("role")
              .eq("id", user.id)
              .maybeSingle();
            if (profile && (profile.role === "admin" || profile.role === "super_admin")) {
              isAdminUser = true;
            }
          }
          if (!isAdminUser) {
            const url = request.nextUrl.clone();
            url.pathname = "/maintenance";
            return applyResponseCookies(NextResponse.redirect(url));
          }
        }
      } catch {
        // Ignore errors in maintenance check
      }
    }

    return supabaseResponse;
  } catch (err) {
    console.error("Middleware Exception:", err);
    return supabaseResponse;
  }
}
