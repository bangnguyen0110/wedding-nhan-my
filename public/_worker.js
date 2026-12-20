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

const CONFIG_KV_KEY = 'published_config';
const WISHES_KV_KEY = 'wishes_list';

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function prettifySlug(slug) {
  return String(slug || '')
    .split('-')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    /* ------------------------------------------------------------------------
       0. BẢO VỆ FILE NỘI BỘ (KHÔNG CHO TRUY CẬP TRỰC TIẾP MÃ NGUỒN WORKER)
       ------------------------------------------------------------------------ */
    if (
      pathname === '/_worker.js' ||
      pathname === '/_redirects' ||
      pathname === '/.assetsignore'
    ) {
      return new Response('Not Found', { status: 404 });
    }

    /* ------------------------------------------------------------------------
       1. API XÁC THỰC ĐĂNG NHẬP TRANG QUẢN TRỊ /adminne (/api/auth)
       ------------------------------------------------------------------------ */
    if (pathname === '/api/auth') {
      if (request.method !== 'POST') {
        return jsonResponse({ ok: false, error: 'Method Not Allowed' }, 405);
      }
      const expectedPass = env.ADMIN_PASS || 'nhanmyadmin';
      const providedPass = request.headers.get('X-Admin-Pass') || '';
      if (providedPass !== expectedPass) {
        return jsonResponse({ ok: false, error: 'Mật khẩu quản trị không đúng' }, 401);
      }
      return jsonResponse({ ok: true, cloudEnabled: Boolean(env.WEDDING_KV) });
    }

    /* ------------------------------------------------------------------------
       2. API ĐỌC / LƯU CẤU HÌNH THIỆP CƯỚI (/api/wedding)
       ------------------------------------------------------------------------ */
    if (pathname === '/api/wedding') {
      if (request.method === 'GET') {
        if (!env.WEDDING_KV) {
          return jsonResponse({ ok: true, cloudEnabled: false, data: null });
        }
        try {
          const data = await env.WEDDING_KV.get(CONFIG_KV_KEY, 'json');
          return jsonResponse({ ok: true, cloudEnabled: true, data: data || null });
        } catch (err) {
          return jsonResponse({ ok: false, error: 'Lỗi đọc dữ liệu KV' }, 500);
        }
      }

      if (request.method === 'POST') {
        const expectedPass = env.ADMIN_PASS || 'nhanmyadmin';
        const providedPass = request.headers.get('X-Admin-Pass') || '';

        if (providedPass !== expectedPass) {
          return jsonResponse({ ok: false, error: 'Sai mật khẩu quản trị (ADMIN_PASS)' }, 401);
        }

        if (!env.WEDDING_KV) {
          return jsonResponse(
            { ok: false, error: 'Chưa gắn KV Namespace tên WEDDING_KV trên Cloudflare' },
            503
          );
        }

        try {
          const body = await request.json();
          if (!body || typeof body !== 'object') {
            return jsonResponse({ ok: false, error: 'Dữ liệu không hợp lệ' }, 400);
          }
          await env.WEDDING_KV.put(CONFIG_KV_KEY, JSON.stringify(body));
          return jsonResponse({ ok: true, savedAt: new Date().toISOString() });
        } catch (err) {
          return jsonResponse({ ok: false, error: 'Không thể lưu dữ liệu vào KV' }, 500);
        }
      }

      return jsonResponse({ ok: false, error: 'Method Not Allowed' }, 405);
    }

    /* ------------------------------------------------------------------------
       3B. API UPLOAD / STREAM / XÓA FILE NHẠC MP3 PLAYLIST (/api/audio)
           Lưu trực tiếp từng file MP3 vào Cloudflare KV (tối đa 24MB/bài)
           và hỗ trợ HTTP Range để phát mượt trên cả iOS Safari & Chrome.
       ------------------------------------------------------------------------ */
    if (pathname === '/api/audio' || pathname.startsWith('/api/audio/')) {
      // Upload file MP3 mới vào Cloudflare KV
      if (pathname === '/api/audio' && request.method === 'POST') {
        const expectedPass = env.ADMIN_PASS || 'nhanmyadmin';
        const providedPass = request.headers.get('X-Admin-Pass') || '';
        if (providedPass !== expectedPass) {
          return jsonResponse({ ok: false, error: 'Sai mật khẩu quản trị (ADMIN_PASS)' }, 401);
        }
        if (!env.WEDDING_KV) {
          return jsonResponse(
            { ok: false, error: 'Chưa gắn KV Namespace WEDDING_KV để lưu file MP3' },
            503
          );
        }
        try {
          const buf = await request.arrayBuffer();
          if (!buf || buf.byteLength === 0) {
            return jsonResponse({ ok: false, error: 'File nhạc rỗng' }, 400);
          }
          if (buf.byteLength > 24 * 1024 * 1024) {
            return jsonResponse({ ok: false, error: 'File MP3 vượt quá giới hạn 24MB/bài' }, 413);
          }

          const rawName = url.searchParams.get('name') || 'wedding-music.mp3';
          const safeName = decodeURIComponent(rawName).slice(0, 120);
          const contentType = request.headers.get('Content-Type') || 'audio/mpeg';
          const id = 'trk_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);

          await env.WEDDING_KV.put('audio:' + id, buf, {
            metadata: { name: safeName, contentType, size: buf.byteLength },
          });

          return jsonResponse({
            ok: true,
            id,
            name: safeName,
            url: '/api/audio/' + id,
            size: buf.byteLength,
          });
        } catch (err) {
          return jsonResponse({ ok: false, error: 'Không thể lưu file MP3 lên Cloudflare KV' }, 500);
        }
      }

      const audioId = pathname.replace('/api/audio/', '').replace(/[^a-zA-Z0-9_-]/g, '');

      // Xóa file MP3 khỏi Cloudflare KV khi admin xóa khỏi playlist
      if (audioId && request.method === 'DELETE') {
        const expectedPass = env.ADMIN_PASS || 'nhanmyadmin';
        const providedPass = request.headers.get('X-Admin-Pass') || '';
        if (providedPass !== expectedPass) {
          return jsonResponse({ ok: false, error: 'Sai mật khẩu quản trị (ADMIN_PASS)' }, 401);
        }
        if (env.WEDDING_KV) {
          try {
            await env.WEDDING_KV.delete('audio:' + audioId);
          } catch (e) {}
        }
        return jsonResponse({ ok: true });
      }

      // Phát / Stream file MP3 cho khách mời (hỗ trợ HTTP Range cho iOS/Android)
      if (audioId && (request.method === 'GET' || request.method === 'HEAD')) {
        if (!env.WEDDING_KV) {
          return new Response('Audio storage not configured', { status: 404 });
        }
        try {
          const { value, metadata } = await env.WEDDING_KV.getWithMetadata('audio:' + audioId, 'arrayBuffer');
          if (!value) {
            return new Response('Audio Not Found', { status: 404 });
          }

          const total = value.byteLength;
          const contentType = metadata?.contentType || 'audio/mpeg';
          const rangeHeader = request.headers.get('Range');

          if (rangeHeader) {
            const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
            if (match) {
              const start = match[1] ? parseInt(match[1], 10) : 0;
              const end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
              if (start >= total || start > end) {
                return new Response(null, {
                  status: 416,
                  headers: { 'Content-Range': `bytes */${total}` },
                });
              }
              const chunk = value.slice(start, end + 1);
              return new Response(request.method === 'HEAD' ? null : chunk, {
                status: 206,
                headers: {
                  'Content-Type': contentType,
                  'Content-Range': `bytes ${start}-${end}/${total}`,
                  'Content-Length': String(chunk.byteLength),
                  'Accept-Ranges': 'bytes',
                  'Cache-Control': 'public, max-age=31536000, immutable',
                },
              });
            }
          }

          return new Response(request.method === 'HEAD' ? null : value, {
            status: 200,
            headers: {
              'Content-Type': contentType,
              'Content-Length': String(total),
              'Accept-Ranges': 'bytes',
              'Cache-Control': 'public, max-age=31536000, immutable',
            },
          });
        } catch (err) {
          return new Response('Audio stream error', { status: 500 });
        }
      }

      return jsonResponse({ ok: false, error: 'Method Not Allowed' }, 405);
    }

    /* ------------------------------------------------------------------------
       4. PHỤC VỤ TỆP TĨNH (/assets/*, ảnh, nhạc mp3, favicon...)
       ------------------------------------------------------------------------ */
    const isStaticAsset =
      pathname.startsWith('/assets/') ||
      /\.(css|js|png|jpe?g|webp|gif|svg|ico|mp3|ogg|wav|woff2?|ttf|json|txt|xml)$/i.test(pathname);

    if (isStaticAsset) {
      return env.ASSETS.fetch(request);
    }

    /* ------------------------------------------------------------------------
       5. ĐIỀU HƯỚNG SPA CHO /, /adminne VÀ /[ten-khach-moi] + NHÚNG SSR-LITE
       ------------------------------------------------------------------------ */
    let indexRes = await env.ASSETS.fetch(
      new Request(new URL('/index.html', url.origin), {
        method: 'GET',
        headers: request.headers,
      })
    );

    if (indexRes.status >= 300 && indexRes.status < 400) {
      indexRes = await env.ASSETS.fetch(
        new Request(new URL('/', url.origin), {
          method: 'GET',
          headers: request.headers,
        })
      );
    }

    if (!indexRes.ok) {
      return indexRes;
    }

    let html = await indexRes.text();
    let publishedConfig = null;

    if (env.WEDDING_KV) {
      try {
        publishedConfig = await env.WEDDING_KV.get(CONFIG_KV_KEY, 'json');
      } catch (e) {
        publishedConfig = null;
      }
    }

    if (publishedConfig) {
      const safeJson = JSON.stringify(publishedConfig).replace(/<\//g, '<\\/');
      html = html.replace(
        '</head>',
        `<script>window.__CLOUD_PUBLISHED_CONFIG__=${safeJson};</script>\n</head>`
      );
    }

    // Cá nhân hóa tiêu đề & thẻ Open Graph (Zalo / Facebook) khi gửi link /[ten-khach-moi]
    const cleanPath = pathname.replace(/^\/+|\/+$/g, '');
    if (cleanPath && cleanPath.toLowerCase() !== 'adminne' && !cleanPath.includes('/')) {
      let slug = cleanPath;
      try {
        slug = decodeURIComponent(cleanPath);
      } catch (e) {}

      const guestEntry = publishedConfig?.guests?.[slug];
      const guestName = guestEntry?.name || prettifySlug(slug);
      const salutation = guestEntry?.salutation || 'Trân trọng kính mời';

      const customTitle = escapeHtml(`Thiệp Cưới — ${salutation} ${guestName}`);
      const customDesc = escapeHtml(
        `${salutation} ${guestName} đến chung vui và chúc phúc trong ngày thành hôn của chúng tôi.`
      );

      html = html.replace(/<title>[\s\S]*?<\/title>/i, `<title>${customTitle}</title>`);
      html = html.replace(
        /<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i,
        `<meta property="og:title" content="${customTitle}" />`
      );
      html = html.replace(
        /<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i,
        `<meta property="og:description" content="${customDesc}" />`
      );
    }

    return new Response(html, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
      },
    });
  },
};
