import { Router } from 'express';
import { z } from 'zod';

import { createAuthMiddleware } from '../../lib/http/auth-middleware.js';
import { createChatUpload, fileChatUpload, presentChatUpload, requireChatUpload } from './chat-uploads.js';

// Mounted at /api/assistant/uploads (chat-uploads.js): a person's uploads to the assistant, read
// and filed as that person. Signed-in members only; MCP credentials do not reach these routes.
const id = z.string().trim().min(1).max(64);
const uploadSchema = z.object({
  contentType: z.string().trim().max(160).optional().default(''),
  // 15 MB of bytes as base64.
  contentsBase64: z.string().min(1).max(21_000_000),
  fileName: z.string().trim().min(1).max(255),
}).strict();
const fileSchema = z.object({
  destination: z.union([
    z.object({ kind: z.literal('project') }).strict(),
    z.object({ channelId: id, folderId: id.nullable().optional(), kind: z.literal('channel') }).strict(),
  ]).optional().default({ kind: 'project' }),
  fileName: z.string().trim().min(1).max(255).optional(),
  projectId: id,
}).strict();

export function createChatUploadsRouter(deps) {
  const router = Router();
  router.use(createAuthMiddleware({ authRepository: deps.authRepository, tokenService: deps.tokenService }));
  const handle = (status, run) => async (request, response, next) => {
    try {
      response.status(status).json(await run(request));
    } catch (error) {
      next(error);
    }
  };
  router.post('/', handle(201, (request) => createChatUpload(deps, request.auth.user, uploadSchema.parse(request.body ?? {}))));
  router.get('/:uploadId', handle(200, async (request) => ({ ok: true, upload: presentChatUpload(await requireChatUpload(deps, request.auth.user, id.parse(request.params.uploadId))) })));
  router.post('/:uploadId/file', handle(201, (request) => fileChatUpload(deps, request.auth.user, id.parse(request.params.uploadId), fileSchema.parse(request.body ?? {}))));
  return router;
}
