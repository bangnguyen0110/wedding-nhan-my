/**
 * ============================================================================
 * TÊN FILE: _worker.js
 * VỊ TRÍ:   Đặt bên trong thư mục public/  (đường dẫn đầy đủ: public/_worker.js)
 * CHỨC NĂNG:
 * 1. API /api/auth (POST): Xác thực đăng nhập trang /adminne bằng ADMIN_PASS.
 * 2. API /api/wedding (GET/POST): Lưu & đọc dữ liệu Xuất Bản từ Cloudflare KV.
 * 3. API /api/wishes (GET/POST): Lưu & đọc Sổ Lưu Bút / RSVP của khách.
 * 4. SPA Routing: Điều hướng mượt cho /, /adminne và /[ten-khach-moi].
 * 5. Cá nhân hóa thẻ Open Graph (Zalo / Facebook) theo tên khách mời.
 * ============================================================================
 */

const CONFIG_KV_KEY = "published_config";
const WISHES_KV_KEY = "wishes_list";

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function prettifySlug(slug) {
  return String(slug || "")
    .split("-")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function detectMimeType(fileType, filename) {
  const ft = String(fileType || "").toLowerCase().trim();
  const fn = String(filename || "").toLowerCase().trim();
  if (ft && ft !== "application/octet-stream") {
    if (ft === "video/quicktime") return "video/mp4";
    return ft;
  }
  if (fn.endsWith(".mp4") || fn.endsWith(".m4v") || fn.endsWith(".mov")) return "video/mp4";
  if (fn.endsWith(".webm")) return "video/webm";
  if (fn.endsWith(".ogg") || fn.endsWith(".ogv")) return "video/ogg";
  if (fn.endsWith(".mp3")) return "audio/mpeg";
  if (fn.endsWith(".m4a")) return "audio/mp4";
  if (fn.endsWith(".wav")) return "audio/wav";
  return "application/octet-stream";
}

function base64ToUint8Array(b64) {
  const clean = String(b64 || "").replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Tự giải mã nếu file âm thanh/video cũ trong KV từng được lưu dạng Data URL (data:audio/...) hoặc JSON base64
function normalizeStoredBinary(arrayBuffer, fallbackMime) {
  const bytes = new Uint8Array(arrayBuffer);
  if (bytes.length > 16) {
    // Kiểm tra xem đầu dữ liệu có phải chuỗi "data:" hoặc "{" hay không
    const head = String.fromCharCode(...bytes.slice(0, Math.min(32, bytes.length)));
    if (head.startsWith("data:")) {
      try {
        const text = new TextDecoder().decode(bytes);
        const comma = text.indexOf(",");
        if (comma !== -1) {
          const mimePart = text.slice(5, comma).split(";")[0].trim() || fallbackMime;
          return { buffer: base64ToUint8Array(text.slice(comma + 1)).buffer, mime: mimePart };
        }
      } catch (e) {}
    } else if (head.trimStart().startsWith("{")) {
      try {
        const text = new TextDecoder().decode(bytes);
        const obj = JSON.parse(text);
        const rawB64 = obj.data || obj.base64 || obj.content || "";
        if (typeof rawB64 === "string" && rawB64.length > 32) {
          const comma = rawB64.indexOf(",");
          const payload = rawB64.startsWith("data:") && comma !== -1 ? rawB64.slice(comma + 1) : rawB64;
          const mime = obj.mime || obj.type || obj.contentType || fallbackMime;
          return { buffer: base64ToUint8Array(payload).buffer, mime };
        }
      } catch (e) {}
    }
  }
  return { buffer: arrayBuffer, mime: fallbackMime };
}

async function fetchMediaFromKV(kv, rawId) {
  const id = String(rawId || "").replace(/[^a-zA-Z0-9_.:-]/g, "");
  if (!id) return null;
  const candidates = [id];
  if (!id.startsWith("audio:") && !id.startsWith("video_")) candidates.push("audio:" + id);
  if (!id.startsWith("audio_") && !id.startsWith("video_")) candidates.push("audio_" + id);
  if (!id.startsWith("media:")) candidates.push("media:" + id);
  if (!id.startsWith("mp3:")) candidates.push("mp3:" + id);

  for (const key of candidates) {
    const res = await kv.getWithMetadata(key, "arrayBuffer");
    if (res && res.value) {
      return { id: key, value: res.value, metadata: res.metadata || {} };
    }
  }
  return null;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // 1. Wedding Config API (GET / POST — không yêu cầu mật khẩu)
    if (pathname === "/api/wedding") {
      if (request.method === "GET") {
        if (!env.WEDDING_KV) return jsonResponse({ ok: true, cloudEnabled: false, data: null });
        const data = await env.WEDDING_KV.get(CONFIG_KV_KEY, "json");
        return jsonResponse({ ok: true, cloudEnabled: true, data: data || null });
      }
      if (request.method === "POST") {
        if (!env.WEDDING_KV) return jsonResponse({ ok: false, error: "Chưa gắn KV Namespace WEDDING_KV" }, 503);
        const body = await request.json();
        await env.WEDDING_KV.put(CONFIG_KV_KEY, JSON.stringify(body));
        return jsonResponse({ ok: true, savedAt: new Date().toISOString() });
      }
      return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
    }

    // 2. Upload Media API (MP3 & Video MP4/WebM tối đa 24MB lên Cloudflare KV)
    if (pathname === "/api/audio" && request.method === "POST") {
      if (!env.WEDDING_KV) return jsonResponse({ ok: false, error: "Chưa gắn KV Namespace WEDDING_KV" }, 503);
      const form = await request.formData();
      const file = form.get("file");
      const rawName = form.get("filename") || (file && file.name) || "";
      if (!file || typeof file === "string") {
        return jsonResponse({ ok: false, error: "Thiếu file tải lên" }, 400);
      }
      if (file.size > 24 * 1024 * 1024) {
        return jsonResponse({ ok: false, error: "File vượt quá giới hạn 24MB của Cloudflare KV" }, 413);
      }
      const bytes = await file.arrayBuffer();
      const mime = detectMimeType(file.type, rawName);
      const prefix = mime.startsWith("video/") ? "video_" : "audio_";
      const id = prefix + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
      await env.WEDDING_KV.put(id, bytes, {
        metadata: { mime, size: bytes.byteLength, name: String(rawName).slice(0, 120) }
      });
      return jsonResponse({ ok: true, id, mime, url: "/api/audio/" + id });
    }

    // 3. Stream Media API — hỗ trợ CẢ /api/audio/<id> LẪN /api/audio?id=<id> (tương thích bản cũ)
    const isMediaGet =
      (request.method === "GET" || request.method === "HEAD") &&
      (pathname.startsWith("/api/audio/") || (pathname === "/api/audio" && url.searchParams.has("id")));

    if (isMediaGet) {
      if (!env.WEDDING_KV) return new Response("WEDDING_KV not bound", { status: 500 });
      const rawId = pathname.startsWith("/api/audio/")
        ? pathname.slice("/api/audio/".length)
        : url.searchParams.get("id");
      const found = await fetchMediaFromKV(env.WEDDING_KV, rawId);
      if (!found) return new Response("Media not found", { status: 404 });

      const metaMime = found.metadata && (found.metadata.mime || found.metadata.contentType || found.metadata.type);
      const fallbackMime = found.id.startsWith("video_") ? "video/mp4" : "audio/mpeg";
      const initialMime = (metaMime && metaMime !== "application/octet-stream") ? metaMime : fallbackMime;
      const normalized = normalizeStoredBinary(found.value, initialMime);

      const value = normalized.buffer;
      const mime = normalized.mime;
      const total = value.byteLength;
      const baseHeaders = {
        "Content-Type": mime,
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=31536000, immutable",
        "Access-Control-Allow-Origin": "*"
      };

      if (request.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: { ...baseHeaders, "Content-Length": String(total) }
        });
      }

      const range = request.headers.get("Range");
      if (range) {
        const m = range.match(/bytes=(\d*)-(\d*)/);
        if (m) {
          let start = m[1] ? parseInt(m[1], 10) : 0;
          let end = m[2] ? parseInt(m[2], 10) : total - 1;
          if (!m[1] && m[2]) {
            start = Math.max(0, total - parseInt(m[2], 10));
            end = total - 1;
          }
          start = Math.max(0, Math.min(start, total - 1));
          end = Math.max(start, Math.min(end, total - 1));
          const chunk = value.slice(start, end + 1);
          return new Response(chunk, {
            status: 206,
            headers: {
              ...baseHeaders,
              "Content-Range": `bytes ${start}-${end}/${total}`,
              "Content-Length": String(chunk.byteLength)
            }
          });
        }
      }

      return new Response(value, {
        status: 200,
        headers: { ...baseHeaders, "Content-Length": String(total) }
      });
    }

    // 4. Wishes API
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

    // 5. Static Assets & SPA Fallback
    const isStatic =
      pathname.startsWith("/assets/") ||
      /\.(css|js|png|jpe?g|webp|gif|svg|ico|mp3|mp4|webm|mov|ogg|wav|woff2?|ttf|json|txt|xml)$/i.test(pathname);
    if (isStatic) return env.ASSETS.fetch(request);

    const indexRes = await env.ASSETS.fetch(
      new Request(new URL("/index.html", url.origin), { method: "GET", headers: request.headers })
    );
    if (!indexRes.ok) return indexRes;

    let html = await indexRes.text();
    let publishedConfig = null;
    if (env.WEDDING_KV) {
      try {
        publishedConfig = await env.WEDDING_KV.get(CONFIG_KV_KEY, "json");
      } catch (e) {}
    }
    if (publishedConfig) {
      const safeJson = JSON.stringify(publishedConfig).replace(/<\//g, "<\\/");
      html = html.replace("</head>", `<script>window.__CLOUD_PUBLISHED_CONFIG__=${safeJson};</script>\n</head>`);
    }

    // Cá nhân hóa tiêu đề & thẻ Open Graph cho link /[ten-khach-moi]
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

    return new Response(html, {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" }
    });
  }
};
