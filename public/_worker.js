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

// Chuẩn hóa MIME cho Audio (iPhone/iPad), Video (MP4/WebM) và Ảnh Thumb (JPG/PNG/WEBP)
function normalizeMimeType(mime, fallbackMime) {
  const m = String(mime || "").toLowerCase().split(";")[0].trim();
  if (!m || m === "application/octet-stream") return fallbackMime || "application/octet-stream";
  if (m === "audio/mp3" || m === "audio/x-mp3" || m === "audio/mpeg3" || m === "audio/x-mpeg") return "audio/mpeg";
  if (m === "audio/x-m4a" || m === "audio/m4a" || m === "audio/aac") return "audio/mp4";
  if (m === "audio/x-wav" || m === "audio/wave") return "audio/wav";
  if (m === "video/quicktime" || m === "video/x-m4v") return "video/mp4";
  if (m === "image/jpg") return "image/jpeg";
  return m;
}

function detectMimeType(fileType, filename) {
  const fn = String(filename || "").toLowerCase().trim();
  let byExt = "";
  if (fn.endsWith(".jpg") || fn.endsWith(".jpeg")) byExt = "image/jpeg";
  else if (fn.endsWith(".png")) byExt = "image/png";
  else if (fn.endsWith(".webp")) byExt = "image/webp";
  else if (fn.endsWith(".mp4") || fn.endsWith(".m4v") || fn.endsWith(".mov")) byExt = "video/mp4";
  else if (fn.endsWith(".webm")) byExt = "video/webm";
  else if (fn.endsWith(".ogg") || fn.endsWith(".ogv")) byExt = "video/ogg";
  else if (fn.endsWith(".mp3")) byExt = "audio/mpeg";
  else if (fn.endsWith(".m4a")) byExt = "audio/mp4";
  else if (fn.endsWith(".wav")) byExt = "audio/wav";
  return normalizeMimeType(fileType, byExt || "application/octet-stream");
}

function base64ToUint8Array(b64) {
  const clean = String(b64 || "").replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function normalizeStoredBinary(arrayBuffer, fallbackMime) {
  const bytes = new Uint8Array(arrayBuffer);
  if (bytes.length > 16) {
    const head = String.fromCharCode(...bytes.slice(0, Math.min(32, bytes.length)));
    if (head.startsWith("data:")) {
      try {
        const text = new TextDecoder().decode(bytes);
        const comma = text.indexOf(",");
        if (comma !== -1) {
          const mimePart = text.slice(5, comma).split(";")[0].trim() || fallbackMime;
          return {
            buffer: base64ToUint8Array(text.slice(comma + 1)).buffer,
            mime: normalizeMimeType(mimePart, fallbackMime)
          };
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
          const mime = normalizeMimeType(obj.mime || obj.type || obj.contentType, fallbackMime);
          return { buffer: base64ToUint8Array(payload).buffer, mime };
        }
      } catch (e) {}
    }
  }
  return { buffer: arrayBuffer, mime: normalizeMimeType(fallbackMime, fallbackMime) };
}

async function fetchMediaFromKV(kv, rawId) {
  const id = String(rawId || "").replace(/[^a-zA-Z0-9_.:-]/g, "");
  if (!id) return null;
  const candidates = [id];
  if (!id.startsWith("audio:") && !id.startsWith("video_") && !id.startsWith("thumb_")) candidates.push("audio:" + id);
  if (!id.startsWith("audio_") && !id.startsWith("video_") && !id.startsWith("thumb_")) candidates.push("audio_" + id);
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

function resolveOgImageUrl(rawImg, origin) {
  const s = String(rawImg || "").trim();
  if (!s || s.startsWith("data:") || s.startsWith("blob:")) return "";
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith("/")) return origin + s;
  return "";
}

function guessImageMimeFromUrl(imgUrl) {
  const u = String(imgUrl || "").toLowerCase().split("?")[0];
  if (u.endsWith(".png")) return "image/png";
  if (u.endsWith(".webp")) return "image/webp";
  return "image/jpeg";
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

    // 2. Upload Media API (hỗ trợ Ảnh Thumb JPG/PNG/WEBP, MP3 & Video MP4/WebM tối đa 24MB lên Cloudflare KV)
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
      let prefix = "audio_";
      let ext = "";
      if (mime.startsWith("image/")) {
        prefix = "thumb_";
        ext = mime === "image/png" ? ".png" : mime === "image/webp" ? ".webp" : ".jpg";
      } else if (mime.startsWith("video/")) {
        prefix = "video_";
      }
      const id = prefix + Date.now() + "_" + Math.random().toString(36).slice(2, 8) + ext;
      await env.WEDDING_KV.put(id, bytes, {
        metadata: { mime, size: bytes.byteLength, name: String(rawName).slice(0, 120) }
      });
      return jsonResponse({ ok: true, id, mime, url: "/api/audio/" + id });
    }

    // 3. Stream Media API — hỗ trợ Ảnh Thumb, Audio (iPhone/iPad Range 206) và Video MP4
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
      let fallbackMime = "audio/mpeg";
      if (found.id.startsWith("thumb_") || /\.(jpe?g|png|webp)$/i.test(found.id)) {
        fallbackMime = guessImageMimeFromUrl(found.id);
      } else if (found.id.startsWith("video_")) {
        fallbackMime = "video/mp4";
      }
      const initialMime = normalizeMimeType(metaMime, fallbackMime);
      const normalized = normalizeStoredBinary(found.value, initialMime);

      const value = normalized.buffer;
      const mime = normalizeMimeType(normalized.mime, fallbackMime);
      const total = value.byteLength;
      const baseHeaders = {
        "Content-Type": mime,
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=31536000, immutable",
        "Access-Control-Allow-Origin": "*",
        "X-Content-Type-Options": "nosniff"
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

    // 6. Server-side inject Open Graph & Twitter Large Image Card (hiện ảnh thumb to 1200×630 trên Zalo, Facebook, Messenger, Telegram)
    const seo = (publishedConfig && publishedConfig.seo) || {};
    const baseTitle = seo.title || "Thiệp Mời Đám Cưới Nhân & Mi";
    const baseDesc = seo.description || "Trân trọng kính mời Quý Khách đến chung vui và chúc phúc trong ngày trọng đại của gia đình chúng tôi.";
    let finalTitle = baseTitle;
    let finalDesc = baseDesc;

    const cleanPath = pathname.replace(/^\/+|\/+$/g, "");
    if (cleanPath && cleanPath.toLowerCase() !== "adminne" && !cleanPath.includes("/")) {
      let slug = cleanPath;
      try { slug = decodeURIComponent(cleanPath); } catch (e) {}
      const g = publishedConfig?.guests?.[slug];
      const guestName = g?.name || prettifySlug(slug);
      const salutation = g?.salutation || "Trân trọng kính mời";
      finalTitle = `${salutation} ${guestName} — ${baseTitle}`;
      finalDesc = `${salutation} ${guestName} đến chung vui và chúc phúc trong ngày thành hôn của chúng tôi.`;
    }

    const ogImageUrl = resolveOgImageUrl(seo.image, url.origin);
    const ogImageMime = guessImageMimeFromUrl(ogImageUrl);
    const safeTitle = escapeHtml(finalTitle);
    const safeDesc = escapeHtml(finalDesc);
    const safePageUrl = escapeHtml(url.href);

    // Gỡ bỏ các thẻ OG/Twitter/description cũ để thay thế đồng nhất, tránh trùng lặp thẻ khiến Zalo/FB đọc sai
    html = html.replace(/<title>[\s\S]*?<\/title>/i, `<title>${safeTitle}</title>`);
    html = html.replace(/<meta\s+name="(?:description|twitter:[^"]+)"[^>]*>\s*/gi, "");
    html = html.replace(/<meta\s+property="og:[^"]+"[^>]*>\s*/gi, "");

    const metaTags = [
      `<meta name="description" content="${safeDesc}">`,
      `<meta property="og:type" content="website">`,
      `<meta property="og:url" content="${safePageUrl}">`,
      `<meta property="og:site_name" content="${escapeHtml(baseTitle)}">`,
      `<meta property="og:title" content="${safeTitle}">`,
      `<meta property="og:description" content="${safeDesc}">`,
      `<meta name="twitter:card" content="summary_large_image">`,
      `<meta name="twitter:title" content="${safeTitle}">`,
      `<meta name="twitter:description" content="${safeDesc}">`
    ];

    if (ogImageUrl) {
      const safeImg = escapeHtml(ogImageUrl);
      metaTags.push(
        `<meta property="og:image" content="${safeImg}">`,
        `<meta property="og:image:secure_url" content="${safeImg}">`,
        `<meta property="og:image:type" content="${ogImageMime}">`,
        `<meta property="og:image:width" content="1200">`,
        `<meta property="og:image:height" content="630">`,
        `<meta property="og:image:alt" content="${safeTitle}">`,
        `<meta name="twitter:image" content="${safeImg}">`
      );
    }

    const configScript = publishedConfig
      ? `<script>window.__CLOUD_PUBLISHED_CONFIG__=${JSON.stringify(publishedConfig).replace(/<\//g, "<\\/")};</script>\n`
      : "";

    html = html.replace("</head>", `${metaTags.join("\n  ")}\n${configScript}</head>`);

    return new Response(html, {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" }
    });
  }
};
