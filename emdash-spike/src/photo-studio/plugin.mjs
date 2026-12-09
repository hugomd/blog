import { definePlugin } from 'emdash';
import { pluginResponse } from 'emdash/plugin';

const isRequestId = value => typeof value === 'string' && /^\d{13}-[a-f0-9]{32}$/.test(value);
const isPhotoId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const errors = new Set(['invalid_upload', 'upload_too_large', 'request_conflict', 'request_expired',
  'upload_limit', 'upload_not_found', 'upload_expired', 'upload_not_initialized', 'invalid_part',
  'upload_completed', 'invalid_capabilities', 'invalid_parts', 'upload_incomplete', 'original_size_mismatch',
  'queue_full', 'not_found', 'not_retryable', 'invalid_cursor', 'original_changed',
  'invalid_metadata', 'invalid_date', 'invalid_membership', 'invalid_album', 'invalid_access', 'invalid_password',
  'invalid_action', 'revision_conflict', 'photo_unavailable', 'library_busy', 'pending_changes', 'publication_conflict']);

function result(value, status = 200) {
  return pluginResponse({ status, headers: { 'Content-Type': 'application/json' },
    body: { kind: 'text', value: JSON.stringify(value) } });
}

function fields(input, required, optional = []) {
  return input !== null && typeof input === 'object' && !Array.isArray(input)
    && required.every(key => Object.hasOwn(input, key))
    && Object.keys(input).every(key => required.includes(key) || optional.includes(key));
}

// Fixed route names, not a browser-selected upstream path. IDs never select a library.
const routes = {
  'library/read': { method: 'GET', resolve(input) {
    if (fields(input, [], ['offset']) && (input.offset === undefined || /^\d{1,6}$/.test(input.offset)))
      return { path: `/library?offset=${input.offset || '0'}` };
  } },
  'library/change': { method: 'POST', maxBytes: 65_536, resolve(input) {
    if (input && Number.isSafeInteger(input.revision) && ['photo', 'album', 'remove-album', 'order', 'add-to-stream'].includes(input.action))
      return { path: '/library/change', body: input };
  } },
  'library/actions': { method: 'POST', maxBytes: 65_536, resolve(input) {
    if (fields(input, ['revision', 'requestId', 'action'], ['photoIds']) && isRequestId(input.requestId))
      return { path: '/library/actions', body: input };
  } },
  'library/control': { method: 'POST', resolve(input) {
    if (fields(input, ['requestId', 'action']) && isRequestId(input.requestId) && ['retry', 'cancel'].includes(input.action))
      return { path: '/library/control', body: input };
  } },
  'uploads/create': { method: 'POST', resolve(input) {
    if (!fields(input, ['requestId', 'filename', 'sourceBytes', 'sourceSha256'])
      || !isRequestId(input.requestId)) return;
    return { path: '/uploads', body: input };
  } },
  'uploads/status': { method: 'GET', resolve(input) {
    if (fields(input, ['requestId']) && isRequestId(input.requestId))
      return { path: `/uploads/${input.requestId}` };
  } },
  'uploads/part': { method: 'POST', resolve(input) {
    if (fields(input, ['requestId', 'partNumber']) && isRequestId(input.requestId)
      && Number.isInteger(input.partNumber) && input.partNumber >= 1 && input.partNumber <= 64)
      return { path: `/uploads/${input.requestId}/parts/${input.partNumber}`, body: {} };
  } },
  'uploads/finalize': { method: 'POST', resolve(input) {
    if (fields(input, ['requestId'], ['parts']) && isRequestId(input.requestId))
      return { path: `/uploads/${input.requestId}/finalize`, body: input.parts === undefined ? {} : { parts: input.parts } };
  } },
  'jobs/list': { method: 'GET', resolve(input) {
    if (fields(input, [], ['after']) && (input.after === undefined
      || typeof input.after === 'string' && /^\d{1,16}$/.test(input.after) && Number.isSafeInteger(Number(input.after))))
      return { path: `/jobs?after=${input.after ?? '0'}` };
  } },
  'jobs/status': { method: 'GET', resolve(input) {
    if (fields(input, ['requestId']) && isRequestId(input.requestId))
      return { path: `/jobs/${input.requestId}` };
  } },
  'jobs/retry': { method: 'POST', resolve(input) {
    if (fields(input, ['requestId']) && isRequestId(input.requestId))
      return { path: `/jobs/${input.requestId}/retry`, body: {} };
  } },
  'photos/get': { method: 'GET', resolve(input) {
    if (fields(input, ['photoId']) && isPhotoId(input.photoId))
      return { path: `/photos/${input.photoId}` };
  } },
  'photos/preview': { method: 'POST', resolve(input) {
    if (fields(input, ['photoId', 'variant']) && isPhotoId(input.photoId)
      && ['640.jpg', '1280.jpg', '2560.jpg', 'video.mp4'].includes(input.variant))
      return { path: `/photos/${input.photoId}/preview`, body: { variant: input.variant } };
  } },
};

export function createPlugin() {
  return definePlugin({ id: 'photo-studio', version: '0.0.0', displayName: 'Photo Studio',
    admin: { entry: '@hugomd/emdash-spike/photo-studio/admin',
      pages: [{ path: '/library', label: 'Photo Studio', icon: 'camera' },
        { path: '/uploads', label: 'Photo uploads', icon: 'upload' }] },
    routes: Object.fromEntries(Object.entries(routes).map(([name, route]) => [name, {
      methods: [route.method], permission: 'plugins:manage', response: 'raw',
      request: route.method === 'GET' ? { body: 'none' } : { body: 'json', maxBytes: route.maxBytes || 16_384 },
      async handler(ctx) {
        // Native handlers receive the original Request; sandbox header filtering does not apply.
        // EmDash resolves bearer tokens before its external provider. Never let a PAT bypass Access.
        if (ctx.request.headers.has('Authorization')) return result({ error: 'interactive_owner_required' }, 403);
        if (ctx.request.headers.get('X-EmDash-Request') !== '1') return result({ error: 'csrf_rejected' }, 403);
        const { env } = await import('cloudflare:workers');
        if (typeof env.PHOTO_STUDIO_OWNER_EMAIL !== 'string' || !env.PHOTO_STUDIO_OWNER_EMAIL
          || typeof env.PHOTO_STUDIO_LIBRARY !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(env.PHOTO_STUDIO_LIBRARY)
          || typeof env.PHOTO_STUDIO_ORIGIN !== 'string' || !/^https?:\/\/[^/]+$/.test(env.PHOTO_STUDIO_ORIGIN)
          || !env.PHOTO_STUDIO_COORDINATOR) return result({ error: 'photo_studio_unavailable' }, 503);
        if (!ctx.user || ctx.user.role !== 50
          || ctx.user.email.toLowerCase() !== env.PHOTO_STUDIO_OWNER_EMAIL.toLowerCase())
          return result({ error: 'owner_required' }, 403);
        const origin = ctx.request.headers.get('Origin');
        if (origin && origin !== env.PHOTO_STUDIO_ORIGIN) return result({ error: 'csrf_rejected' }, 403);
        const target = route.resolve(ctx.input);
        if (!target) return result({ error: 'invalid_request' }, 400);
        try {
          // Construct a new request: no cookies, Access JWT, Authorization, or caller headers escape.
          const response = await env.PHOTO_STUDIO_COORDINATOR.fetch(
            `http://photo-studio/libraries/${env.PHOTO_STUDIO_LIBRARY}${target.path}`, {
              method: route.method, redirect: 'manual', signal: AbortSignal.timeout(15_000),
              ...(target.body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(target.body) }),
            });
          let size = 0;
          const value = await new Response(response.body?.pipeThrough(new TransformStream({
            transform(chunk, controller) {
              size += chunk.byteLength;
              if (size > (name === 'library/read' ? 1_048_576 : 65_536)) throw new Error('Response too large');
              controller.enqueue(chunk);
            },
          }))).json();
          if (response.status === 200 || response.status === 202) return result(value, response.status);
          if ([400, 404, 409, 410, 413, 429].includes(response.status) && errors.has(value?.error))
            return result({ error: value.error }, response.status);
        } catch {
          // The caller can safely retry its same immutable request ID after an unknown outcome.
        }
        return result({ error: 'photo_studio_unavailable' }, 503);
      },
    }])),
  });
}
