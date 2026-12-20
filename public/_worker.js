const CONFIG_KV_KEY = "published_config";
const WISHES_KV_KEY = "wishes_list";

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function escapeHtml(str) {
  return String(str || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function prettifySlug(slug) {
  return String(slug || "").split("-").filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (pathname === "/api/auth") {
      if (request.method !== "POST") return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
      const expectedPass = env.ADMIN_PASS || "nhanmyadmin";
      if ((request.headers.get("X-Admin-Pass") || "") !== expectedPass) return jsonResponse({ ok: false, error: "Sai mật khẩu" }, 401);
      return jsonResponse({ ok: true, cloudEnabled: Boolean(env.WEDDING_KV) });
    }

    if (pathname === "/api/wedding") {
      if (request.method === "GET") {
        if (!env.WEDDING_KV) return jsonResponse({ ok: true, cloudEnabled: false, data: null });
        const data = await env.WEDDING_KV.get(CONFIG_KV_KEY, "json");
        return jsonResponse({ ok: true, cloudEnabled: true, data: data || null });
      }
      if (request.method === "POST") {
        const expectedPass = env.ADMIN_PASS || "nhanmyadmin";
        if ((request.headers.get("X-Admin-Pass") || "") !== expectedPass) return jsonResponse({ ok: false, error: "Sai mật khẩu ADMIN_PASS" }, 401);
        if (!env.WEDDING_KV) return jsonResponse({ ok: false, error: "Chưa gắn KV Namespace WEDDING_KV" }, 503);
        const body = await request.json();
        await env.WEDDING_KV.put(CONFIG_KV_KEY, JSON.stringify(body));
        return jsonResponse({ ok: true, savedAt: new Date().toISOString() });
      }
      return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
    }

    if (pathname === "/api/wishes") {
      if (request.method === "GET") {
        if (!env.WEDDING_KV) return jsonResponse({ ok: true, cloudEnabled: false, data: [] });
        const list = await env.WEDDING_KV.get(WISHES_KV_KEY, "json");
        return jsonResponse({ ok: true, cloudEnabled: true, data: Array.isArray(list) ? list : [] });
      }
      if (request.method === "POST") {
        if (!env.WEDDING_KV) return jsonResponse({ ok: true, cloudEnabled: false });
        const item = await request.json();
        const name = String(item?.name || "").trim().slice(0, 100);
        const status = String(item?.status || "Sẽ tham dự").trim().slice(0, 80);
        const wish = String(item?.wish || "").trim().slice(0, 600);
        if (!name || !wish) return jsonResponse({ ok: false, error: "Thiếu dữ liệu" }, 400);
        const cur = (await env.WEDDING_KV.get(WISHES_KV_KEY, "json")) || [];
        const list = Array.isArray(cur) ? cur : [];
        list.unshift({ name, status, wish, createdAt: new Date().toISOString() });
        await env.WEDDING_KV.put(WISHES_KV_KEY, JSON.stringify(list.slice(0, 300)));
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
    }

    const isStatic = pathname.startsWith("/assets/") || /\.(css|js|png|jpe?g|webp|gif|svg|ico|mp3|ogg|wav|woff2?|ttf|json|txt|xml)$/i.test(pathname);
    if (isStatic) return env.ASSETS.fetch(request);

    const indexRes = await env.ASSETS.fetch(new Request(new URL("/index.html", url.origin), { method: "GET", headers: request.headers }));
    if (!indexRes.ok) return indexRes;

    let html = await indexRes.text();
    let publishedConfig = null;
    if (env.WEDDING_KV) {
      try { publishedConfig = await env.WEDDING_KV.get(CONFIG_KV_KEY, "json"); } catch (e) {}
    }
    if (publishedConfig) {
      const safeJson = JSON.stringify(publishedConfig).replace(/<\//g, "<\\/");
      html = html.replace("</head>", `<script>window.__CLOUD_PUBLISHED_CONFIG__=${safeJson};</script>\n</head>`);
    }

    const cleanPath = pathname.replace(/^\/+|\/+$/g, "");
    if (cleanPath && cleanPath.toLowerCase() !== "adminne" && !cleanPath.includes("/")) {
      let slug = cleanPath;
      try { slug = decodeURIComponent(cleanPath); } catch (e) {}
      const g = publishedConfig?.guests?.[slug];
      const guestName = g?.name || prettifySlug(slug);
      const salutation = g?.salutation || "Trân trọng kính mời";
      const customTitle = escapeHtml(`Thiệp Cưới — ${salutation} ${guestName}`);
      const customDesc = escapeHtml(`${salutation} ${guestName} đến chung vui và chúc phúc trong ngày thành hôn của chúng tôi.`);
      html = html.replace(/<title>[\s\S]*?<\/title>/i, `<title>${customTitle}</title>`);
      html = html.replace(/<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:title" content="${customTitle}" />`);
      html = html.replace(/<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:description" content="${customDesc}" />`);
    }

    return new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } });
  },
};
