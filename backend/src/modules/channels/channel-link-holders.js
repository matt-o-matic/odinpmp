// Tagging people who use a task access link into a channel.
//
// A member who posts in a channel can tag anyone with task access on the project through a link
// that is not turned off. Tagging them adds them to the channel as a guest (guests.service.js),
// with the invitation email every guest gets, so they sign in with an emailed code and read and
// reply there like any other guest. The tag is written `@[Name](resource:<resourceId>)` and stored
// as the guest's `@[Name](stakeholder:<id>)`, so the mention notifies them as it does guests.
// Guests can't tag people in; a tag of someone who may not be added stays as plain `@Name`.
import { buildOperationLogContext, logBackendError } from '../../lib/logging/backend-logger.js';
import { linkHoldersOnProject } from '../access/access-comments.js';
import { normalizeAccessEmail } from '../access/access-links.js';
import { admitChannelGuest } from '../guests/guests.service.js';

const RESOURCE_TOKEN = /@\[([^\]\n]{1,120})\]\(resource:([A-Za-z0-9_-]{1,64})\)/g;

function plainLabel(label) {
  return `@${String(label ?? '').replace(/\s+/g, ' ').trim()}`;
}

function canTagIn(ctx, channel) {
  return Boolean(ctx?.user && ctx.canCollaborate && !ctx.readOnly && channel && !channel.archivedAt);
}

async function isWorkspaceMember(deps, email, tenantId) {
  const user = await deps.authRepository?.findUserByEmail?.(email);
  return Boolean(user?.memberships?.some((membership) => membership.tenantId === tenantId));
}

/** The link holders who are not in the channel yet, whom this member may tag in. */
async function holdersOutside(deps, ctx, channel) {
  if (!canTagIn(ctx, channel) || !deps.assistantRepository || !deps.guestSessionsRepository) return [];
  const holders = await linkHoldersOnProject(deps, { projectId: ctx.projectId, tenantId: ctx.tenantId });
  if (!holders.length) return [];
  const guests = new Set(((await deps.projectRepository.listChannelGuests?.({ channelId: channel.id, tenantId: ctx.tenantId })) ?? []).map((guest) => normalizeAccessEmail(guest.email)));
  const outside = [];
  for (const holder of holders) {
    if (guests.has(normalizeAccessEmail(holder.email)) || await isWorkspaceMember(deps, holder.email, ctx.tenantId)) continue;
    outside.push(holder);
  }
  return outside;
}

/** The mention picker's entries for them. */
export async function linkHolderMentionables(deps, ctx, channel) {
  return (await holdersOutside(deps, ctx, channel)).map((holder) => ({
    detail: 'Task access link · tag to add', kind: 'link', name: holder.name, ref: `resource:${holder.resourceId}`,
  }));
}

/**
 * Adds each link holder a channel post tags to the channel and returns the body with their tags
 * turned into guest tags. Any other `resource:` tag becomes plain `@Name`. A failure to add one
 * leaves their tag plain and never stops the post.
 */
export async function tagLinkHoldersIn(deps, ctx, channel, body, { ipAddress = '' } = {}) {
  const text = String(body ?? '');
  const tagged = [...text.matchAll(RESOURCE_TOKEN)].map((match) => match[2]);
  if (!tagged.length) return text;
  const holders = new Map((await holdersOutside(deps, ctx, channel)).filter((holder) => tagged.includes(holder.resourceId)).map((holder) => [holder.resourceId, holder]));
  const admitted = new Map();
  for (const holder of holders.values()) {
    try {
      const { stakeholder } = await admitChannelGuest(deps, {
        channel, email: normalizeAccessEmail(holder.email), ipAddress, name: holder.name, tenantId: ctx.tenantId, user: ctx.user, via: 'tag',
      });
      admitted.set(holder.resourceId, stakeholder);
    } catch (error) {
      logBackendError({
        context: buildOperationLogContext('channels.tagLinkHolder', { projectId: ctx.projectId, tenantId: ctx.tenantId, userId: ctx.user?.id }),
        error,
        level: 'warn',
        message: 'A tagged link holder could not be added to the channel; the tag was saved as plain text.',
      });
    }
  }
  return text.replace(RESOURCE_TOKEN, (_raw, label, resourceId) => {
    const stakeholder = admitted.get(resourceId);
    return stakeholder ? `@[${label}](stakeholder:${stakeholder.id})` : plainLabel(label);
  });
}
