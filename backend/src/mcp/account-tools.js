import { z } from 'zod';

import { OdinApiError } from './api-client.js';

// Account help a workspace admin can ask an agent for. The reset link goes only to the member's
// own email address; neither the agent nor the admin sees it.

const PATH = '/api/tenants/password-resets';

/** Registers the account tools on createOdinMcpServer's `tool` helper. */
export function registerAccountTools({ api, dryRun, tool }) {
  tool('odin_send_password_reset', [
    'Email a member of the workspace a link to set a new password, for someone who forgot theirs or is locked out.',
    'Name the member by email or userId (odin_list_project_members lists both). The link goes only to their own address and works once;',
    'it expires in 24 hours, and setting the new password signs them out everywhere. Their current password keeps working until then.',
    'Refused with 409 no_password for an account that signs in with Google or enterprise SSO, and email_blocked when mail to them is blocked.',
    'Every call sends another email, and earlier links keep working until one is used. Needs a workspace admin and a connection that covers every project.',
  ].join(' '), z.object({
    email: z.string().trim().email().max(320).optional().describe('The member\'s email address.'),
    userId: z.string().trim().min(1).max(64).optional().describe('The member\'s user id.'),
    dryRun,
  }).strict(), async (args) => {
    if (Boolean(args.email) === Boolean(args.userId)) throw new OdinApiError(400, 'invalid_input', 'Give either email or userId.');
    const body = args.email ? { email: args.email } : { userId: args.userId };
    if (args.dryRun) return { ok: true, dryRun: true, validation: 'schema_only', authorizationChecked: false, request: { method: 'POST', path: PATH, body } };
    const result = await api.request('POST', PATH, { body });
    return { ok: true, emailed: true, userId: result.userId, name: result.name, email: result.email, linkExpiresAt: result.expiresAt };
  }, { write: true, purpose: 'Send a workspace member a password reset email when they forgot their password.' });
}
