import { z } from 'zod';

import { OdinApiError } from './api-client.js';

// Filing a file the user uploaded to the assistant chat into the project
// (modules/assistant/chat-uploads.js). The in-app assistant only: an MCP client has no chat
// uploads, and these routes refuse MCP credentials.

function remap(error, mapping) {
  if (error instanceof OdinApiError && mapping[error.status]) {
    const [code, message] = mapping[error.status];
    throw new OdinApiError(error.status, code, message, { outcomeUnknown: error.outcomeUnknown });
  }
  throw error;
}

/** Registers the chat upload tools on createOdinToolCatalog's `tool` helper (assistant only). */
export function registerAssistantUploadTools({ api, dryRun, extended = false, id, tool }) {
  if (!extended) return;
  tool('odin_file_chat_upload', [
    'Save a file the user attached to this chat (its upload id is in the message, "uploaded to this chat as upload …") into the project, as an ordinary project file.',
    'Only when the user asks to save, file, keep or upload it. destination: { kind: "project" } for the project\'s own files (the default), or { kind: "channel", channelId, folderId? }',
    'for a channel\'s library or one of its folders (odin_list_file_folders lists them). fileName renames it; omit to keep the uploaded name.',
    'Uploads are kept for 72 hours; after that the user has to attach the file again. A channel\'s guests see files filed there.',
  ].join(' '), z.object({
    projectId: id,
    uploadId: id,
    destination: z.union([
      z.object({ kind: z.literal('project') }).strict(),
      z.object({ channelId: id, folderId: id.nullable().optional(), kind: z.literal('channel') }).strict(),
    ]).optional(),
    fileName: z.string().trim().min(1).max(255).optional(),
    dryRun,
  }).strict(), async (args) => {
    const path = `/api/assistant/uploads/${encodeURIComponent(args.uploadId)}/file`;
    const body = { destination: args.destination ?? { kind: 'project' }, projectId: args.projectId, ...(args.fileName ? { fileName: args.fileName } : {}) };
    if (args.dryRun) return { ok: true, dryRun: true, validation: 'schema_only', authorizationChecked: false, request: { method: 'POST', path, body } };
    try {
      const result = await api.request('POST', path, { body });
      return { ok: true, file: result.file };
    } catch (error) {
      return remap(error, {
        404: ['upload_not_found', 'That upload is gone (uploads are kept 72 hours) or the folder or channel was not found. Ask the user to attach the file again, or check the destination with odin_list_file_folders.'],
        409: ['not_filed', 'Odin refused to file it there. The channel may be archived, or a file with that name may be held. Try another place or name.'],
      });
    }
  }, { write: true, purpose: 'Save a file the user attached to this chat into the project or a channel folder.' });
}
