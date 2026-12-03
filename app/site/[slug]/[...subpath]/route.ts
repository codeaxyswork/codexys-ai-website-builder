import { NextResponse } from "next/server";
import { createAdminClient, createClient } from "@/utils/supabase/server";
import { assemblePublishedWebsite } from "@/lib/site-renderer";
import { getCachedSiteData, setCachedSiteData, invalidateCachedSiteData } from "@/lib/site-cache";
import { getWebsitePublicUrl, getWebsitePageUrl, getWebsitePreviewUrl } from "@/lib/domain-resolver";
import { checkWebsitePublicVisibility, renderWebsiteSuspendedHTML } from "@/lib/lifecycle/website-lifecycle-engine";
import { getMimeType } from "@/lib/zip/zip-extractor";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const revalidate = 0;

export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string; subpath: string[] }> }
): Promise<Response> {
  const t0 = performance.now();
  try {
    const { slug, subpath } = await params;
    const pathSegments = subpath || [];
    const pathStr = pathSegments.join("/");
    const cleanSlug = slug.toLowerCase().trim().replace(/\/+$/, "");

    const supabase = createAdminClient();

    const cleanAssetPath = decodeURIComponent(pathStr).replace(/^\/+/, "").trim();
    const isStaticAsset = /\.(css|js|mjs|png|jpg|jpeg|gif|webp|svg|ico|woff|woff2|ttf|otf|eot|json|map|pdf|mp4|webm|mp3|txt|xml)$/i.test(cleanAssetPath);

    // 2. Fetch website lookup by published_slug OR slug OR custom_domain (cached for 60s on published sites)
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
    if (hasAuthCookie && (!isStaticAsset || !website.is_published)) {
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

    // Lifecycle & Suspension Gate: If published HTML page, verify public visibility (10-day trial or active paid plan)
    // Skip for static assets so public CSS/JS/images/fonts don't pay DB subscription query overhead per file
    if (website.is_published && !isStaticAsset) {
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
    const cacheKey = `subpage_${cleanSlug}_${pathStr.toLowerCase().trim().replace(/^\/+|\/+$/g, "")}`;
    const cachedHtml = !isPreview && !isStaticAsset ? getCachedSiteData<string>(cacheKey) : null;
    if (cachedHtml) {
      const dur = (performance.now() - t0).toFixed(1);
      console.log(`[PUBLIC_SUBPAGE_CACHE_HIT] slug=${slug} subpath=${pathStr} total=${dur}ms`);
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

    // WWW Redirection Safeguard: When www is enabled, redirect www.example.com/subpath -> example.com/subpath (308 Permanent)
    if (website.custom_domain && website.www_domain_configured !== false) {
      const cleanCustom = website.custom_domain.toLowerCase().trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
      const cleanWww = `www.${cleanCustom}`;
      if (hostHeader === cleanWww) {
        let redirectTarget = `https://${cleanCustom}/${pathStr}`;
        try {
          const urlObj = new URL(request.url);
          if (urlObj.search) {
            redirectTarget += urlObj.search;
          }
        } catch {}
        return NextResponse.redirect(redirectTarget, 308);
      }
    }

    // Direct platform route safeguard: Redirect direct requests to /site/{slug}/{subpath} to canonical public URL.
    // When rewritten internally by middleware (e.g. user visits https://brand.codeaxys.com/about-us),
    // the x-codeaxys-internal-rewrite header is "true", so it renders directly.
    const isInternalRewrite = request.headers.get("x-codeaxys-internal-rewrite") === "true";

    if (!isInternalRewrite) {
      let isPreview = false;
      try {
        const urlObj = new URL(request.url);
        isPreview = urlObj.searchParams.get("preview") === "true" || urlObj.searchParams.get("preview") === "1";
      } catch {}

      const canonicalUrl = isPreview
        ? getWebsitePreviewUrl(website, { subpath: pathStr })
        : getWebsitePageUrl(website, pathStr);

      if (canonicalUrl && !canonicalUrl.includes("/site/")) {
        return NextResponse.redirect(canonicalUrl, 308);
      }
    }

    // 2.5 Special file handling (llms.txt & google site verification)
    const lowerFile = (pathSegments[0] || "").toLowerCase().trim();
    if (pathSegments.length === 1 && (lowerFile === "llms.txt" || lowerFile === "llms")) {
      const { generateAIWebsiteManifest } = await import("@/lib/seo-manifest");
      const baseUrl = getWebsitePublicUrl(website);
      const manifestText = await generateAIWebsiteManifest(supabase, website.id, { baseUrl });
      if (manifestText) {
        return new Response(manifestText, {
          status: 200,
          headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600, s-maxage=86400" },
        });
      }
    } else if (pathSegments.length === 1 && lowerFile.startsWith("google") && lowerFile.endsWith(".html")) {
      const { data: seo } = await supabase.from("website_seo").select("google_site_verification_token").eq("website_id", website.id).single();
      const tokenFromFilename = lowerFile.slice(6, -5).trim();
      const configuredToken = (seo?.google_site_verification_token || "").trim();
      if (configuredToken && (configuredToken === tokenFromFilename || configuredToken.includes(tokenFromFilename) || tokenFromFilename.includes(configuredToken))) {
        return new Response(`google-site-verification: ${pathSegments[0]}`, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=3600, s-maxage=86400" },
        });
      }
    }

    // 2.7 Static Asset Serving (CSS, JS, images, fonts, icons, media, SVG, JSON)
    if (isStaticAsset) {
      // 1. Stream directly from Supabase Storage public CDN URL (avoids buffering binary in function memory)
      try {
        const storagePath = `${website.id}/files/${cleanAssetPath}`;
        const { data: pubData } = supabase.storage
          .from("website-assets")
          .getPublicUrl(storagePath);

        if (pubData?.publicUrl) {
          const storageRes = await fetch(pubData.publicUrl);
          if (storageRes.ok && storageRes.body) {
            const mimeType = getMimeType(cleanAssetPath);
            return new Response(storageRes.body, {
              status: 200,
              headers: {
                "Content-Type": mimeType,
                "Cache-Control": "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400",
                "CDN-Cache-Control": "public, s-maxage=3600, stale-while-revalidate=86400",
                "Access-Control-Allow-Origin": "*",
                "X-Content-Type-Options": "nosniff",
              },
            });
          }
        }
      } catch {
        // Fallback to _raw_files check below
      }

      // 2. Fallback: check design_plan._raw_files (for in-memory text assets like CSS/JS)
      if (Array.isArray(website.design_plan?._raw_files)) {
        const rawMatch = website.design_plan._raw_files.find(
          (f: { path?: string; content?: string }) =>
            f.path === cleanAssetPath ||
            f.path === pathStr ||
            f.path === `/${cleanAssetPath}` ||
            f.path?.toLowerCase() === cleanAssetPath.toLowerCase()
        );
        if (rawMatch && typeof rawMatch.content === "string") {
          const mimeType = getMimeType(cleanAssetPath);
          return new Response(rawMatch.content, {
            status: 200,
            headers: {
              "Content-Type": mimeType,
              "Cache-Control": "public, max-age=86400",
              "Access-Control-Allow-Origin": "*",
              "X-Content-Type-Options": "nosniff",
            },
          });
        }
      }

      // Static asset not found in storage or design_plan
      return new Response("", {
        status: 404,
        headers: {
          "Content-Type": getMimeType(cleanAssetPath),
          "Cache-Control": "public, max-age=3600",
        },
      });
    }

    // 3. Build candidate path matches
    const cleanSubpath = pathStr.toLowerCase().trim().replace(/^\/+|\/+$/g, "");
    const bareSubpath = cleanSubpath.endsWith(".html") ? cleanSubpath.slice(0, -5) : cleanSubpath;

    const candidatePaths = Array.from(
      new Set([
        pathStr,
        cleanSubpath,
        `${cleanSubpath}/`,
        `${cleanSubpath}.html`,
        `${cleanSubpath}/index.html`,
        `/${cleanSubpath}`,
        `/${cleanSubpath}/`,
        `/${cleanSubpath}.html`,
        `/${cleanSubpath}/index.html`,
        bareSubpath,
        `${bareSubpath}/`,
        `${bareSubpath}.html`,
        `/${bareSubpath}`,
      ])
    );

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
        .in("path", candidatePaths)
        .limit(1)
        .maybeSingle(),
    ]);
    const tDataEnd = performance.now();

    let targetPage = pageRes.data;

    // Fallback: search all page paths for website to match normalized slug if not found by direct path candidates
    if (!targetPage || !targetPage.html_content) {
      const { data: allPageMeta } = await supabase
        .from("website_pages")
        .select("id, path, html_content, css_content, js_content")
        .eq("website_id", website.id);

      if (allPageMeta && allPageMeta.length > 0) {
        const { normalizePageSlug } = await import("@/lib/migration/link-localizer");
        const matched = allPageMeta.find((p: { id: string; path: string; html_content?: string | null; css_content?: string | null; js_content?: string | null }) => {
          const norm = normalizePageSlug(p.path);
          return norm === bareSubpath || norm === cleanSubpath;
        });
        if (matched) {
          targetPage = matched;
        }
      }
    }

    if (!targetPage || !targetPage.html_content) {
      return new Response(render404HTML(`Page '${pathStr}' Not Found`), {
        status: 404,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // 4. Assemble production HTML with clean public link normalization
    const tAssembleStart = performance.now();

    let sanitizedHtml = targetPage.html_content || "";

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
      cssContent: targetPage.css_content,
      jsContent: targetPage.js_content,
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

    // Store rendered subpage document in memory cache for instant future loads
    setCachedSiteData(cacheKey, renderedDoc, 300000);

    console.log(`[PUBLIC_SUBPAGE_METRICS] slug=${slug} subpath=${pathStr} total=${totalDur}ms webLookup=${webDur}ms pageFetch=${dataDur}ms assemble=${assembleDur}ms`);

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
    console.error("Public Subpage Render Route Error:", err);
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
