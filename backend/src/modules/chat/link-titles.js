import { z } from 'zod';

import { PROJECT_CAPABILITIES } from '../../lib/auth/project-capabilities.js';
import { fetchPageTitle } from '../../lib/http/page-title.js';
import { createTokenBucket } from '../../lib/http/token-bucket.js';
import { isHiddenByModule } from '../engagements/engagement-guard.js';
import { fileContentQuerySchema } from '../vault/vault.schema.js';
import { requireFileCapability } from '../vault/vault.service.js';

const input = z.object({ urls: z.array(z.string().max(4096)).min(1).max(8), web: z.boolean().default(false) }).strict();

export async function memberFileForTitle(deps, user, fileId) {
  const tenantId = user.memberships[0].tenantId;
  const file = await deps.projectRepository.getFileRecord({ fileId, tenantId });
  if (!file?.projectId || await isHiddenByModule(deps, file.projectId)) return null;
  await requireFileCapability(user, file.projectId, deps.projectRepository, PROJECT_CAPABILITIES.FILE_READ);
  return file;
}

// Only Odin's own file routes can name a vault file. Ignore unrelated links with a ?file= field.
function fileTarget(url, appPath) {
  const path = url.pathname.replace(/\/$/, '');
  const document = /^\/api\/public\/requirements\/[^/]+\/documents\/([^/]+)\/content$/.exec(path);
  if (document) return { fileId: decodeURIComponent(document[1]) };
  const api = /^\/api\/(?:(?:projects\/([^/]+)|guest)\/)?files\/([^/]+)\/(content|download|view|preview-url|download-url|versions)$/.exec(path);
  if (api) {
    const versions = url.searchParams.getAll('version');
    if (versions.length > 1) return null;
    const { version } = fileContentQuerySchema.parse({ version: api[3] === 'versions' ? undefined : versions[0] });
    return { fileId: decodeURIComponent(api[2]), projectId: api[1] && decodeURIComponent(api[1]), version };
  }
  const fileId = url.searchParams.get('file');
  if (!fileId) return null;
  const route = appPath && path.startsWith(appPath + '/') ? path.slice(appPath.length) : path;
  const project = /^\/(?:projects|engagements)\/([^/]+)(?:\/(?:files|channels))?$/.exec(route);
  if (project) return { fileId, projectId: decodeURIComponent(project[1]), channelId: url.searchParams.get('channel') };
  const channel = /^\/(?:chat\/channels\/([^/]+)|guest\/channels)\/([^/]+)$/.exec(route);
  if (channel) return { fileId, projectId: channel[1] && decodeURIComponent(channel[1]), channelId: decodeURIComponent(channel[2]) };
  return null;
}

export function createLinkTitleResolver(deps) {
  const app = URL.parse(deps.frontendAppUrl || 'http://localhost:5173/app');
  const appPath = app?.pathname.replace(/\/$/, '') ?? '';
  const origins = new Set([app?.origin, URL.parse(deps.backendPublicUrl)?.origin, ...(deps.corsAllowedOrigins ?? [])].filter(Boolean));
  const blockedHosts = new Set([...origins].map((origin) => URL.parse(origin)?.hostname.replace(/\.$/, '')));
  const readPage = deps.fetchPageTitle ?? fetchPageTitle;
  const budget = createTokenBucket({ capacity: 48, refillPerSecond: 1 });
  const cache = new Map();
  const active = new Map();

  // Coalesce repeated addresses on send. A single workspace can use at most half the slots.
  function webTitle(url, tenantId) {
    const key = JSON.stringify([tenantId, url.href]);
    const hit = cache.get(key);
    if (hit?.expires > Date.now()) return hit.result;
    const count = active.get(tenantId) ?? 0;
    if (count >= 8 || [...active.values()].reduce((sum, n) => sum + n, 0) >= 16) return null;
    active.set(tenantId, count + 1);
    const entry = { expires: Infinity };
    entry.result = readPage(url, { blockedHosts }).catch(() => null).then((title) => {
      const remaining = active.get(tenantId) - 1;
      if (remaining) active.set(tenantId, remaining);
      else active.delete(tenantId);
      entry.expires = Date.now() + (title ? 30 * 60_000 : 60_000);
      return title;
    });
    if (cache.size >= 1024) cache.delete(cache.keys().next().value);
    cache.set(key, entry);
    return entry.result;
  }

  return async function resolveLinkTitles(body, { tenantId, reader, readFile, allowVersions = false }) {
    const { urls, web } = input.parse(body);
    // Public lookups cost one per website. Reading a conversation lists up to eight
    // local files per request and has its own allowance, independent of sends.
    const allowed = budget.take(JSON.stringify([tenantId, reader, web]), web ? urls.length : 1).allowed;
    const files = Array(urls.length).fill(null);
    const titles = await Promise.all(urls.map(async (value, index) => {
      const url = URL.parse(value);
      if (!allowed || !url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
      url.hash = '';
      // Web labels are shared with the message. A filename must never become a shared label.
      if (web) return origins.has(url.origin) ? null : webTitle(url, tenantId);
      if (!origins.has(url.origin)) return null;
      try {
        const target = fileTarget(url, appPath);
        if (!readFile || !target?.fileId || target.fileId.length > 64) return null;
        const file = await readFile(target.fileId);
        if (!file || (target.projectId && target.projectId !== file.projectId)) return null;
        if (target.channelId && (file.targetType !== 'channel' || file.targetId !== target.channelId)) return null;
        if (target.version != null && !allowVersions) return null;
        const selected = target.version == null ? file :
          await deps.projectRepository.describeFileVersion({ fileId: file.id, tenantId, version: target.version });
        if (!selected?.fileName) return null;
        // Only return identifiers the reader needs. Each action checks access again.
        files[index] = { id: target.fileId, contentType: selected.contentType, version: selected.version,
          ...(allowVersions ? { projectId: file.projectId } : {}) };
        return selected.fileName;
      } catch {
        // A missing file and one this reader cannot open look the same.
        return null;
      }
    }));
    return { ok: true, titles, ...(files.some(Boolean) ? { files } : {}) };
  };
}
