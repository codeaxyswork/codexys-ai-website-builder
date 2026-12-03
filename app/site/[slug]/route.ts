import { NextResponse } from "next/server";
import { createAdminClient, createClient } from "@/utils/supabase/server";
import { assemblePublishedWebsite } from "@/lib/site-renderer";
import { getCachedSiteData, setCachedSiteData, invalidateCachedSiteData } from "@/lib/site-cache";
import { getWebsitePublicUrl, getWebsitePreviewUrl } from "@/lib/domain-resolver";
import { checkWebsitePublicVisibility, renderWebsiteSuspendedHTML } from "@/lib/lifecycle/website-lifecycle-engine";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const revalidate = 0;

export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string }> }
) {
  const t0 = performance.now();
  try {
    const { slug } = await params;
    const cleanSlug = slug.toLowerCase().trim().replace(/\/+$/, "");

    const supabase = createAdminClient();

    // 1. Fetch website lookup by published_slug OR slug OR custom_domain (cached for 60s on published sites)
    const rootDomainSlug = cleanSlug.startsWith("www.") ? cleanSlug.slice(4) : cleanSlug;
    const metaCacheKey = `site_meta_${cleanSlug}`;

    const tWebStart = performance.now();
    type CachedWebsiteRecord = {
      id: string;
      user_id: string;
      title: string;
      published_slug?: string | null;
      slug?: string | null;
      custom_domain?: string | null;
      custom_domain_verified?: boolean | null;
      custom_domain_status?: string | null;
      www_domain_configured?: boolean | null;
      is_published: boolean;
      design_plan?: { migration?: { domain?: string; originalUrl?: string }; _raw_files?: Array<{ path?: string; content?: string }> } | null;
      created_at?: string;
    };
    let website = getCachedSiteData<CachedWebsiteRecord>(metaCacheKey);
    let websiteErr: unknown = null;
    if (!website) {
      const res = await supabase
        .from("websites")
        .select("id, user_id, title, published_slug, slug, custom_domain, custom_domain_verified, custom_domain_status, www_domain_configured, is_published, design_plan, created_at")
        .or(`published_slug.eq.${cleanSlug},slug.eq.${cleanSlug},custom_domain.eq.${cleanSlug},custom_domain.eq.${rootDomainSlug}`)
        .maybeSingle();
      website = res.data;
      websiteErr = res.error;
      if (website && website.is_published) {
        setCachedSiteData(metaCacheKey, website, 60000);
      }
    }
    const tWebEnd = performance.now();

    if (websiteErr || !website) {
      return new Response(render404HTML("Website Not Found"), {
        status: 404,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // Check if authenticated user is the website owner or preview mode is requested
    let isOwner = false;
    let isPreview = false;
    try {
      const urlObj = new URL(request.url);
      isPreview = urlObj.searchParams.get("preview") === "true" || urlObj.searchParams.get("preview") === "1";
    } catch {}

    const hasAuthCookie = (request.headers.get("cookie") || "").includes("sb-");
    if (hasAuthCookie) {
      try {
        const authSupabase = await createClient();
        const { data: authData } = await authSupabase.auth.getUser();
        if (authData?.user?.id && authData.user.id === website.user_id) {
          isOwner = true;
        }
      } catch {
        // Non-owner
      }
    }

    // Security Check: If website is unpublished draft, allow access ONLY to authenticated owner OR when preview parameter is present
    if (!website.is_published) {
      if (!isOwner && !isPreview) {
        return new Response(render404HTML("Website Not Found"), {
          status: 404,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
    }

    // Lifecycle & Suspension Gate: If published, verify public visibility (10-day trial or active paid plan)
    if (website.is_published) {
      const visibility = await checkWebsitePublicVisibility(website, supabase);
      if (!visibility.isPubliclyVisible) {
        // Evict any stale cache for this website so suspended sites cannot be served from cache
        invalidateCachedSiteData(cleanSlug);
        if (website.published_slug) invalidateCachedSiteData(website.published_slug);

        // If owner or preview mode, allow viewing in dashboard with warning
        if (!isOwner && !isPreview) {
          return new Response(renderWebsiteSuspendedHTML(website.title), {
            status: 503,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-cache, no-store, must-revalidate",
              "X-Robots-Tag": "noindex, nofollow",
            },
          });
        }
      }
    }

    // Memory Cache Check: Only serve cached HTML if website is verified publicly visible (or owner/preview)
    const cacheKey = `homepage_${cleanSlug}`;
    const cachedHtml = !isPreview ? getCachedSiteData<string>(cacheKey) : null;
    if (cachedHtml) {
      const dur = (performance.now() - t0).toFixed(1);
      console.log(`[PUBLIC_SITE_CACHE_HIT] slug=${slug} total=${dur}ms`);
      const isPublicCacheable = website.is_published && !isPreview && !isOwner;
      return new Response(cachedHtml, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": isPublicCacheable
            ? "public, max-age=60, s-maxage=3600, stale-while-revalidate=604800"
            : "private, no-cache, no-store, must-revalidate",
          ...(isPublicCacheable ? { "CDN-Cache-Control": "public, s-maxage=3600, stale-while-revalidate=604800" } : {}),
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "SAMEORIGIN",
          "Server-Timing": `total;dur=${dur}, cache;dur=0`,
        },
      });
    }

    const hostHeader = (request.headers.get("host") || "").split(":")[0].toLowerCase().trim();

    // WWW Redirection Safeguard: When www is enabled, redirect www.example.com -> example.com (308 Permanent)
    if (website.custom_domain && website.www_domain_configured !== false) {
      const cleanCustom = website.custom_domain.toLowerCase().trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
      const cleanWww = `www.${cleanCustom}`;
      if (hostHeader === cleanWww) {
        let redirectTarget = `https://${cleanCustom}/`;
        try {
          const urlObj = new URL(request.url);
          if (urlObj.search) {
            redirectTarget += urlObj.search;
          }
        } catch {}
        return NextResponse.redirect(redirectTarget, 308);
      }
    }

    // Direct platform route safeguard: Redirect direct requests to /site/{slug} to canonical public URL.
    // When rewritten internally by middleware (e.g. user visits https://brand.codeaxys.com/),
    // the x-codeaxys-internal-rewrite header is "true", so it renders directly.
    const isInternalRewrite = request.headers.get("x-codeaxys-internal-rewrite") === "true";

    if (!isInternalRewrite) {
      let isPreview = false;
      try {
        const urlObj = new URL(request.url);
        isPreview = urlObj.searchParams.get("preview") === "true" || urlObj.searchParams.get("preview") === "1";
      } catch {}

      const canonicalUrl = isPreview ? getWebsitePreviewUrl(website) : getWebsitePublicUrl(website);
      if (canonicalUrl && !canonicalUrl.includes("/site/")) {
        return NextResponse.redirect(canonicalUrl, 308);
      }
    }

    // 2. Fetch SEO settings & active homepage page in parallel (LOAD ONLY 1 PAGE, NOT ALL 20)
    const tDataStart = performance.now();
    const [seoRes, pageRes] = await Promise.all([
      supabase
        .from("website_seo")
        .select("*")
        .eq("website_id", website.id)
        .maybeSingle(),
      supabase
        .from("website_pages")
        .select("html_content, css_content, js_content, path")
        .eq("website_id", website.id)
        .in("path", ["index.html", "/", "index.htm"])
        .limit(1)
        .maybeSingle(),
    ]);
    const tDataEnd = performance.now();

    let mainPage = pageRes.data;

    // Fallback if index.html isn't named strictly "index.html"
    if (!mainPage || !mainPage.html_content) {
      const { data: fallbackPage } = await supabase
        .from("website_pages")
        .select("html_content, css_content, js_content, path")
        .eq("website_id", website.id)
        .limit(1)
        .maybeSingle();
      mainPage = fallbackPage;
    }

    if (!mainPage || !mainPage.html_content) {
      return new Response(render404HTML("Website Page Content Empty"), {
        status: 404,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // 3. Assemble production HTML with clean public link normalization
    const tAssembleStart = performance.now();

    let sanitizedHtml = mainPage.html_content || "";

    // 1. Generic source domain link localization: If website was migrated, rewrite any absolute links pointing to the original domain to clean root-relative paths
    const extraDomain = website?.design_plan?.migration?.domain || website?.design_plan?.migration?.originalUrl;
    if (extraDomain) {
      try {
        const cleanDomain = extraDomain.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").trim().toLowerCase();
        if (cleanDomain) {
          const escDom = cleanDomain.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&");
          sanitizedHtml = sanitizedHtml.replace(new RegExp(`href=["']https?:\\/\\/(?:www\\.)?${escDom}\\/?([^"']*)["']`, "gi"), (_match: string, pGroup: string) => {
            const cPath = (pGroup || "").trim().replace(/^\/+|\/+$/g, "");
            return cPath ? `href="/${cPath}"` : `href="/"`;
          });
        }
      } catch {}
    }

    // 2. Universal cleanup: Strip any leaked internal /site/{slug}/ prefixes from HTML links
    sanitizedHtml = sanitizedHtml.replace(/href=["'](?:\/site\/[a-zA-Z0-9_-]+)(\/[^"']*)?["']/gi, (_match: string, restGroup: string) => {
      const cPath = (restGroup || "").trim().replace(/^\/+|\/+$/g, "");
      return cPath ? `href="/${cPath}"` : `href="/"`;
    });

    // 3. Normalize logo/home links to clean root "/"
    sanitizedHtml = sanitizedHtml.replace(/href=["']\/(?:index\.html?|home|default)?["']/gi, `href="/"`);

    const migrationDomain = website?.design_plan?.migration?.domain || website?.design_plan?.migration?.originalUrl || null;

    const renderedDoc = assemblePublishedWebsite({
      htmlContent: sanitizedHtml,
      cssContent: mainPage.css_content,
      jsContent: mainPage.js_content,
      seoSettings: seoRes.data || null,
      websiteTitle: website.title,
      migrationDomain,
      slug: website.published_slug || cleanSlug,
    });
    const tAssembleEnd = performance.now();

    const totalDur = (performance.now() - t0).toFixed(1);
    const webDur = (tWebEnd - tWebStart).toFixed(1);
    const dataDur = (tDataEnd - tDataStart).toFixed(1);
    const assembleDur = (tAssembleEnd - tAssembleStart).toFixed(1);

    // Store rendered document in memory cache for instant future loads
    setCachedSiteData(cacheKey, renderedDoc, 300000);
    setCachedSiteData(`website_${website.id}`, website, 300000);

    console.log(`[PUBLIC_SITE_METRICS] slug=${slug} total=${totalDur}ms webLookup=${webDur}ms pageFetch=${dataDur}ms assemble=${assembleDur}ms`);

    const isPublicCacheable = website.is_published && !isPreview && !isOwner;
    return new Response(renderedDoc, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": isPublicCacheable
          ? "public, max-age=60, s-maxage=3600, stale-while-revalidate=604800"
          : "private, no-cache, no-store, must-revalidate",
        ...(isPublicCacheable ? { "CDN-Cache-Control": "public, s-maxage=3600, stale-while-revalidate=604800" } : {}),
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "SAMEORIGIN",
        "Server-Timing": `total;dur=${totalDur}, web;dur=${webDur}, db;dur=${dataDur}, assemble;dur=${assembleDur}`,
      },
    });
  } catch (err: unknown) {
    console.error("Public Site Render Route Error:", err);
    return new Response(render404HTML("Internal Server Error"), {
      status: 500,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }
}

function render404HTML(message: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>404 - Page Not Found</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #f8fafc; color: #0f172a; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
    .card { background: white; border: 1px solid #e2e8f0; padding: 2.5rem; border-radius: 1rem; text-align: center; max-width: 400px; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); }
    h1 { font-size: 3rem; margin: 0 0 0.5rem 0; color: #9333ea; font-weight: 800; }
    p { font-size: 0.95rem; color: #64748b; margin-bottom: 1.5rem; }
    a { display: inline-block; background: #9333ea; color: white; text-decoration: none; padding: 0.6rem 1.25rem; border-radius: 0.5rem; font-size: 0.875rem; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <h1>404</h1>
    <p>${message}</p>
    <a href="/">Return to AI Website Builder</a>
  </div>
</body>
</html>`;
}
