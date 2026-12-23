import { createHash, randomUUID } from 'node:crypto';

import { HttpError } from '../../lib/errors/http-error.js';
import { buildOperationLogContext, logBackendError } from '../../lib/logging/backend-logger.js';
import { documentKind, isTextFile, readableFileText, uploadFileForUser } from '../vault/vault.service.js';

// Files a person uploads to an assistant chat. Each is
// scanned, its text read once (Word, Excel, PowerPoint, PDF and text files) and kept for 72 hours
// in its own storage, apart from the project's files, so nobody else sees it. Until then the
// assistant can file it into the project when the person asks (fileChatUpload). An hourly sweep
// deletes what has expired (purgeExpiredChatUploads).

export const CHAT_UPLOAD_LIFETIME_MS = 72 * 60 * 60 * 1000;
export const CHAT_UPLOAD_MAX_BYTES = 15 * 1024 * 1024;
export const CHAT_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)$/i;
const IMAGE_EXTENSIONS = { gif: 'image/gif', jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

function primaryTenantId(user) {
  const tenantId = user?.memberships?.[0]?.tenantId ?? null;
  if (!tenantId) throw new HttpError(403, 'This account is not assigned to a tenant.');
  return tenantId;
}

const iso = (value) => (value ? new Date(value).toISOString() : null);

// 0112_assistant_uploads
export async function ensureMysqlChatUploadsSchema(executor) {
  await executor.execute(`
    CREATE TABLE IF NOT EXISTS assistant_uploads (
      id CHAR(36) NOT NULL PRIMARY KEY,
      tenant_id CHAR(36) NOT NULL,
      user_id CHAR(36) NOT NULL,
      file_name VARCHAR(255) NOT NULL,
      content_type VARCHAR(160) NOT NULL,
      kind VARCHAR(16) NOT NULL,
      size_bytes INT NOT NULL,
      sha256 CHAR(64) NOT NULL,
      text MEDIUMTEXT NULL,
      text_error VARCHAR(255) NULL,
      created_at DATETIME(3) NOT NULL,
      expires_at DATETIME(3) NOT NULL,
      filed_file_id CHAR(36) NULL,
      filed_project_id CHAR(36) NULL,
      filed_at DATETIME(3) NULL,
      KEY idx_assistant_uploads_owner (tenant_id, user_id),
      KEY idx_assistant_uploads_expires (expires_at)
    )
  `);
}

const fromRow = (row) => (row ? {
  contentType: row.content_type ?? row.contentType,
  createdAt: iso(row.created_at ?? row.createdAt),
  expiresAt: iso(row.expires_at ?? row.expiresAt),
  fileName: row.file_name ?? row.fileName,
  filedAt: iso(row.filed_at ?? row.filedAt),
  filedFileId: row.filed_file_id ?? row.filedFileId ?? null,
  filedProjectId: row.filed_project_id ?? row.filedProjectId ?? null,
  id: row.id,
  kind: row.kind,
  sha256: row.sha256,
  size: Number(row.size_bytes ?? row.size ?? 0),
  tenantId: row.tenant_id ?? row.tenantId,
  text: row.text ?? null,
  textError: row.text_error ?? row.textError ?? null,
  userId: row.user_id ?? row.userId,
} : null);

export function createInMemoryChatUploadsRepository() {
  const rows = new Map();
  return {
    rows,
    async create(upload) { rows.set(upload.id, { ...upload }); return fromRow(upload); },
    async get({ id, tenantId }) { const row = rows.get(id); return row && row.tenantId === tenantId ? fromRow(row) : null; },
    async markFiled({ fileId, id, now, projectId }) { const row = rows.get(id); if (row) Object.assign(row, { filedAt: now.toISOString(), filedFileId: fileId, filedProjectId: projectId }); },
    async listExpired({ limit = 100, now }) { return [...rows.values()].filter((row) => Date.parse(row.expiresAt) <= now.valueOf()).slice(0, limit).map(fromRow); },
    async remove({ id }) { rows.delete(id); },
  };
}

export function createMysqlChatUploadsRepository({ pool }) {
  return {
    async create(upload) {
      await pool.execute(
        `INSERT INTO assistant_uploads (id, tenant_id, user_id, file_name, content_type, kind, size_bytes, sha256, text, text_error, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [upload.id, upload.tenantId, upload.userId, upload.fileName, upload.contentType, upload.kind, upload.size, upload.sha256, upload.text, upload.textError, new Date(upload.createdAt), new Date(upload.expiresAt)],
      );
      return fromRow(upload);
    },
    async get({ id, tenantId }) {
      const [rows] = await pool.execute('SELECT * FROM assistant_uploads WHERE id = ? AND tenant_id = ? LIMIT 1', [id, tenantId]);
      return fromRow(rows[0]);
    },
    async markFiled({ fileId, id, now, projectId }) {
      await pool.execute('UPDATE assistant_uploads SET filed_file_id = ?, filed_project_id = ?, filed_at = ? WHERE id = ?', [fileId, projectId, now, id]);
    },
    async listExpired({ limit = 100, now }) {
      const [rows] = await pool.query('SELECT id, tenant_id, user_id, file_name, content_type, kind, size_bytes, sha256, created_at, expires_at FROM assistant_uploads WHERE expires_at <= ? ORDER BY expires_at LIMIT ?', [now, limit]);
      return rows.map(fromRow);
    },
    async remove({ id }) {
      await pool.execute('DELETE FROM assistant_uploads WHERE id = ?', [id]);
    },
  };
}

/** Object storage in memory, for the app without a configured store (tests). */
export function createInMemoryChatUploadStorage() {
  const objects = new Map();
  return {
    objects,
    async delete(id) { objects.delete(id); },
    async read(id) { if (!objects.has(id)) throw new Error('Object not found.'); return Buffer.from(objects.get(id)); },
    async write(id, bytes) { objects.set(id, Buffer.from(bytes)); },
  };
}

function imageTypeOf(fileName, contentType) {
  if (IMAGE_TYPES.test(contentType)) return contentType.toLowerCase().replace('image/jpg', 'image/jpeg');
  const extension = /\.([a-z0-9]{1,5})$/i.exec(fileName)?.[1]?.toLowerCase() ?? '';
  return IMAGE_EXTENSIONS[extension] ?? null;
}

const OFFICE_LEGACY = /\.(doc|xls|ppt)$/i;

/** 'image', 'document' or 'text', or a 415 naming what the chat takes. */
export function chatUploadKind({ contentType, fileName }) {
  if (imageTypeOf(fileName, contentType)) return 'image';
  const file = { contentType, fileName };
  if (documentKind(file)) return 'document';
  if (isTextFile(file)) return 'text';
  const hint = OFFICE_LEGACY.test(fileName) ? ' Save it as .docx, .xlsx or .pptx first.' : '';
  throw new HttpError(415, `${fileName}: the assistant reads Word, Excel and PowerPoint files (.docx, .xlsx, .pptx), PDFs, text files and images.${hint}`, { details: { code: 'unsupported_type' } });
}

export function presentChatUpload(upload) {
  return {
    contentType: upload.contentType,
    expiresAt: upload.expiresAt,
    fileName: upload.fileName,
    filed: upload.filedFileId ? { fileId: upload.filedFileId, projectId: upload.filedProjectId } : null,
    id: upload.id,
    kind: upload.kind,
    readable: upload.kind === 'image' || Boolean(upload.text),
    size: upload.size,
    textError: upload.textError,
  };
}

/** Saves one upload: checks its type and size, scans it, reads its text, stores the bytes. */
export async function createChatUpload(deps, user, { contentType = '', contentsBase64, fileName }) {
  const tenantId = primaryTenantId(user);
  const name = String(fileName ?? '').trim().replace(/[\r\n]/g, ' ').slice(0, 255) || 'file';
  const bytes = Buffer.from(String(contentsBase64 ?? ''), 'base64');
  if (!bytes.length) throw new HttpError(400, `${name} is empty.`, { details: { code: 'empty_file' } });
  const kind = chatUploadKind({ contentType, fileName: name });
  const type = kind === 'image' ? imageTypeOf(name, contentType) : (contentType || 'application/octet-stream');
  const limit = kind === 'image' ? CHAT_IMAGE_MAX_BYTES : CHAT_UPLOAD_MAX_BYTES;
  if (bytes.length > limit) throw new HttpError(413, `${name} is larger than ${Math.round(limit / 1048576)} MB.`, { details: { code: 'too_large', maxBytes: limit } });
  if (deps.fileScanner?.enabled) {
    const scan = await deps.fileScanner.scanBytes(bytes);
    if (!scan?.clean) throw new HttpError(422, `${name} failed the virus scan, so it was not attached.`, { details: { code: 'infected' } });
  }
  let text = null;
  let textError = null;
  if (kind !== 'image') {
    try {
      text = await readableFileText({ contentType: type, fileName: name }, bytes);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      textError = error.message.slice(0, 255);
    }
  }
  const now = deps.clock ? deps.clock() : new Date();
  const upload = {
    contentType: type,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.valueOf() + CHAT_UPLOAD_LIFETIME_MS).toISOString(),
    fileName: name,
    id: randomUUID(),
    kind,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length,
    tenantId,
    text,
    textError,
    userId: user.id,
  };
  await deps.chatUploadStorage.write(upload.id, bytes);
  try {
    await deps.chatUploadsRepository.create(upload);
  } catch (error) {
    await deps.chatUploadStorage.delete(upload.id).catch(() => {});
    throw error;
  }
  return { ok: true, upload: presentChatUpload(upload) };
}

/** One of the person's own uploads that has not expired, or a 404. */
export async function requireChatUpload(deps, user, uploadId) {
  const upload = await deps.chatUploadsRepository.get({ id: uploadId, tenantId: primaryTenantId(user) });
  const now = deps.clock ? deps.clock() : new Date();
  if (!upload || upload.userId !== user.id || Date.parse(upload.expiresAt) <= now.valueOf()) {
    throw new HttpError(404, 'That upload is gone. Uploads to the assistant are kept for 72 hours; attach the file again.', { details: { code: 'upload_not_found' } });
  }
  return upload;
}

/** What a chat message carries for an upload: its text, or an image the model can look at. */
export async function chatUploadInput(deps, user, uploadId) {
  const upload = await requireChatUpload(deps, user, uploadId);
  const base = { mimeType: upload.contentType, name: upload.fileName, size: upload.size, uploadId: upload.id, expiresAt: upload.expiresAt };
  if (upload.kind === 'image') {
    const bytes = await deps.chatUploadStorage.read(upload.id);
    return { ...base, dataUrl: `data:${upload.contentType};base64,${Buffer.from(bytes).toString('base64')}` };
  }
  return { ...base, ...(upload.text ? { text: upload.text } : { textError: upload.textError ?? 'Its text could not be read.' }) };
}

/**
 * Files an upload into a project, as the person: the project's top level, or a channel and
 * folder. It becomes an ordinary project file, under the upload's name or `fileName`.
 */
export async function fileChatUpload(deps, user, uploadId, { destination = { kind: 'project' }, fileName, projectId }) {
  const upload = await requireChatUpload(deps, user, uploadId);
  const bytes = await deps.chatUploadStorage.read(upload.id);
  const target = destination.kind === 'channel'
    ? { folderId: destination.folderId ?? null, targetId: destination.channelId, targetType: 'channel' }
    : { targetId: projectId, targetType: 'project' };
  const saved = await uploadFileForUser(user, projectId, {
    ...target,
    fileContentsBase64: Buffer.from(bytes).toString('base64'),
    fileDescription: '',
    fileName: String(fileName ?? '').trim() || upload.fileName,
    fileType: upload.contentType,
  }, deps.projectRepository, deps.complianceRepository ?? null);
  const file = saved.file ?? saved;
  await deps.chatUploadsRepository.markFiled({ fileId: file.id, id: upload.id, now: deps.clock ? deps.clock() : new Date(), projectId });
  return { file: { fileName: file.fileName, folderId: file.folderId ?? null, id: file.id, targetId: file.targetId, targetType: file.targetType }, ok: true };
}

/** Deletes expired uploads and their bytes. Returns how many went. */
export async function purgeExpiredChatUploads(deps, { limit = 200 } = {}) {
  const now = deps.clock ? deps.clock() : new Date();
  const expired = await deps.chatUploadsRepository.listExpired({ limit, now });
  let removed = 0;
  for (const upload of expired) {
    try {
      await deps.chatUploadStorage.delete(upload.id);
      await deps.chatUploadsRepository.remove({ id: upload.id });
      removed += 1;
    } catch (error) {
      logBackendError({ context: buildOperationLogContext('assistant.chatUploads.purge', { uploadId: upload.id }), error, level: 'warn', message: 'An expired assistant upload could not be deleted.' });
    }
  }
  return removed;
}
