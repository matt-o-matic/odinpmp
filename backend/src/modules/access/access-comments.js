import { markdownToSafeHtml } from '../../lib/content/email-markdown.js';
import { publishProjectChanged } from '../../lib/events/project-live-events.js';
import { buildOperationLogContext, logBackendError } from '../../lib/logging/backend-logger.js';
import { placeMentions } from '../../lib/mentions/mention-markup.js';
import { buildMentionNotification, extractMentionSpans } from '../../lib/mentions/mention-notifications.js';
import { isHiddenByModule } from '../engagements/engagement-guard.js';
import { queueMentionEmail } from '../mail/mail.service.js';
import { portalMentionKey } from '../requirements/mentions/mention-tokens.js';
import { RESOURCE_ASSIGNEE_PREFIX, resourceAssigneeId, resourceIdFromAssignee } from '../resource-finance/assignee-resources.js';
import { buildAccessLinkUrl, generateAccessToken, hashAccessToken } from './access-links.js';
import {
  accessServiceDeps,
  evaluateEmailAccess,
  findItem,
  invalid,
  linkActor,
  nowFor,
  ownItem,
  presentComment,
  readProject,
  taskGrantFor,
  visibleItem,
  visibleWork,
  resolveAccessToken,
} from './access.service.js';

// Tags on work-item comments for people who use a task access link.
// Someone with "Their work" can be tagged only on their own epics, stories and tasks;
// someone with "Everyone's work" on any item their link shows. Through the link they comment and
// tag on the same items: people with access to the project and other link holders who can see
// the item. Their tag is a mention span with `resource:<resourceId>` as its id, and the email it
// sends carries a new token on their access link, which opens the item.

const ITEM_TYPES = new Set(['epic', 'story', 'task']);
const LINK_TOKEN_PATTERN = /@\[([^\]\n]{1,120})\]\(person:([A-Za-z0-9_-]{1,64})\)/g;
// Project roles come from the project; workspace admins and managers reach every project.
const WORKSPACE_PROJECT_ROLES = new Set(['admin', 'manager']);

function sameText(left, right) {
  return String(left ?? '').toLowerCase().includes(String(right ?? '').trim().toLowerCase());
}

/**
 * The people with a task access link who can be tagged on an item: an active grant on the
 * project (or the pursuit task assigned to them), a link that is not turned off, and the item on
 * their link. `[{ assigneeId, email, name, resourceId, scope }]`. `query` narrows by name first.
 */
export async function linkHoldersForItem(rawDeps, { itemId, project = null, projectId, query = '', settings = null, tenantId }) {
  const deps = accessServiceDeps(rawDeps);
  if (!deps.accessRepository || !deps.resourceFinanceRepository) return [];
  const loaded = project ? { project, settings } : await readProject(deps, { projectId, tenantId }).catch(() => null);
  const found = loaded?.project ? findItem(loaded.project, itemId) : null;
  if (!found) return [];
  const assigned = resourceIdFromAssignee(found.item.assigneeId);
  const holders = await linkHoldersOnProject(deps, { alsoResourceIds: assigned ? [assigned] : [], projectId, query, tenantId });
  return holders
    .filter((holder) => visibleWork(loaded.project, {
      assigneeId: holder.assigneeId, doneStates: null, guestsSeeBoard: Boolean(loaded.settings?.guestsSeeBoard), pursuitOnly: Boolean(holder.pursuitOnly), scope: holder.scope,
    }).items.some((entry) => entry.item.id === itemId))
    .map(({ pursuitOnly: _pursuitOnly, ...holder }) => holder);
}

/**
 * Everyone with task access on a project through a link that is not turned off: an active grant
 * (or a pursuit task assigned to one of `alsoResourceIds`), an active profile with no login and an
 * email. `[{ assigneeId, email, name, pursuitOnly, resourceId, scope }]`, by name.
 */
export async function linkHoldersOnProject(rawDeps, { alsoResourceIds = [], projectId, query = '', tenantId }) {
  const deps = accessServiceDeps(rawDeps);
  if (!deps.accessRepository || !deps.resourceFinanceRepository) return [];
  const grants = (await deps.accessRepository.listTaskAccess({ projectId, tenantId })).filter((grant) => !grant.revokedAt);
  const candidates = new Set([...grants.map((grant) => grant.resourceId), ...alsoResourceIds]);
  if (!candidates.size || await isHiddenByModule(deps, projectId)) return [];

  const { resources = [] } = await deps.resourceFinanceRepository.listSnapshot({ tenantId });
  const now = nowFor(deps);
  const holders = [];
  for (const resource of resources) {
    if (!candidates.has(resource.id) || resource.userId || resource.status !== 'active' || !resource.email) continue;
    if (query && !sameText(resource.name, query)) continue;
    const tasks = (await evaluateEmailAccess(deps, { email: resource.email, now, tenantId })).projects.get(projectId)?.tasks;
    if (tasks?.resource?.id !== resource.id) continue;
    const link = await deps.accessRepository.findLinkByEmail({ email: resource.email, tenantId });
    if (link?.revokedAt) continue;
    holders.push({ assigneeId: resourceAssigneeId(resource.id), email: resource.email, name: resource.name, pursuitOnly: Boolean(tasks.pursuitOnly), resourceId: resource.id, scope: tasks.scope });
  }
  return holders.sort((left, right) => left.name.localeCompare(right.name));
}

/** Link holders as the app's mention picker lists them, after the workspace's users. */
export async function appLinkMentionables(deps, { projectId, query = '', targetId, targetType, tenantId }) {
  if (!ITEM_TYPES.has(targetType) || !targetId) return [];
  const holders = await linkHoldersForItem(deps, { itemId: targetId, projectId, query, tenantId });
  return holders.map((holder) => ({ detail: 'No login · task access link', email: '', id: holder.assigneeId, name: holder.name, picture: '' }));
}

/** People with access to the project: its members, and the workspace's admins and managers. */
async function projectPeople(deps, { projectId, tenantId }) {
  const valid = await deps.projectRepository.getValidUsers?.({ projectId, tenantId });
  const people = new Map();
  for (const member of valid?.project_users ?? []) {
    if (member?.id) people.set(String(member.id), String(member.name ?? '').trim() || 'Team member');
  }
  for (const user of valid?.tenant_users ?? []) {
    if (user?.id && WORKSPACE_PROJECT_ROLES.has(String(user.role ?? '').toLowerCase())) people.set(String(user.id), String(user.name ?? '').trim() || 'Team member');
  }
  return [...people].map(([id, name]) => ({ id, name }));
}

/**
 * The people someone using a link may tag on an item, each with the opaque key the link writes
 * back (`person:<key>`): no internal ids reach the link.
 */
async function linkTagPeople(deps, { grant, itemId, project, projectId, settings, tenantId }) {
  const [members, holders] = await Promise.all([
    projectPeople(deps, { projectId, tenantId }),
    linkHoldersForItem(deps, { itemId, project, projectId, settings, tenantId }),
  ]);
  const people = [
    ...members.map((member) => ({ actorRef: `user:${member.id}`, detail: 'Team', id: member.id, name: member.name })),
    ...holders.map((holder) => ({ actorRef: holder.assigneeId, detail: 'Task access', id: holder.assigneeId, name: holder.name })),
  ].filter((person) => person.id !== grant.assigneeId);
  return people.map((person) => ({ ...person, key: portalMentionKey(projectId, person.actorRef) }));
}

// An item someone may comment on through the link: their own, or with "Everyone's work" any item
// the link shows.
function commentableItem(project, itemId, grant, settings) {
  return grant.scope === 'all' && !grant.pursuitOnly ? visibleItem(project, itemId, grant, settings) : ownItem(project, itemId, grant);
}

export async function listTaskMentionablesForToken(rawDeps, { projectId, taskId, token }) {
  const deps = accessServiceDeps(rawDeps);
  const access = await resolveAccessToken(deps, { token });
  const grant = taskGrantFor(access, projectId);
  const { project, settings } = await readProject(deps, { projectId, tenantId: access.tenantId });
  commentableItem(project, taskId, grant, settings);
  const people = await linkTagPeople(deps, { grant, itemId: taskId, project, projectId, settings, tenantId: access.tenantId });
  return {
    ok: true,
    people: people
      .map((person) => ({ detail: person.detail, kind: person.detail === 'Team' ? 'team' : 'link', name: person.name, ref: `person:${person.key}` }))
      .sort((left, right) => left.name.localeCompare(right.name)),
  };
}

/**
 * The comment a link writes, as Odin stores it: Markdown to safe HTML, with each `@[Name](person:<key>)`
 * that names someone they may tag turned into the mention span that emails them. Anything else
 * stays as plain `@Name`.
 */
export function linkCommentHtml(text, people) {
  const byKey = new Map(people.map((person) => [person.key, person]));
  const tagged = new Map();
  const plain = String(text ?? '').replace(LINK_TOKEN_PATTERN, (_raw, label, key) => {
    const person = byKey.get(key);
    if (!person) return `@${label}`;
    tagged.set(person.id, { id: person.id, name: person.name });
    return `@${person.name}`;
  });
  const html = markdownToSafeHtml(plain);
  return { html: html && tagged.size ? placeMentions(html, [...tagged.values()]) : html, tagged: [...tagged.values()] };
}

/** A comment from the link, on their own work or, with "Everyone's work", on any item shown. */
export async function createTaskCommentForToken(rawDeps, { input, projectId, taskId, token }) {
  const deps = accessServiceDeps(rawDeps);
  const access = await resolveAccessToken(deps, { token });
  const grant = taskGrantFor(access, projectId);
  const { project, settings } = await readProject(deps, { projectId, tenantId: access.tenantId });
  const { itemType } = commentableItem(project, taskId, grant, settings);
  const people = /\]\(person:/.test(input.text)
    ? await linkTagPeople(deps, { grant, itemId: taskId, project, projectId, settings, tenantId: access.tenantId })
    : [];
  const { html } = linkCommentHtml(input.text, people);
  if (!html) throw invalid('Write something to comment.', 'comment_empty');
  const actor = linkActor(grant);
  const comment = await deps.projectRepository.addComment({
    comment: html, parentId: null, projectId, targetId: taskId, targetType: itemType, tenantId: access.tenantId, user: actor,
  });
  await notifyLinkHolderMentions(deps, {
    author: actor, commentId: comment?.id, html: comment?.comment ?? html, project, projectId, settings, targetId: taskId, targetType: itemType, tenantId: access.tenantId,
  });
  publishProjectChanged(deps.liveEventBus, projectId, { actor, itemId: taskId, reason: 'task-access-commented' });
  return { comment: presentComment(comment, grant.assigneeId), ok: true };
}

function targetNames(found) {
  if (!found) return { epicName: null, storyName: null, taskName: null };
  return {
    epicName: found.epic?.name ?? null,
    storyName: found.itemType === 'epic' ? null : found.story?.name ?? null,
    taskName: found.itemType === 'task' ? found.item.name ?? null : null,
  };
}

/**
 * Emails each link holder a comment tags, if they can be tagged on that item, with a new token on
 * their access link that opens it. Once per comment: an edit that keeps the tag sends nothing
 * new. A failure is logged and never undoes the comment.
 */
export async function notifyLinkHolderMentions(rawDeps, { author, commentId, html, project = null, projectId, settings = null, targetId, targetType, tenantId }) {
  const deps = accessServiceDeps(rawDeps);
  const tagged = [...new Set(extractMentionSpans(html).map((span) => span.userId).filter((id) => id.startsWith(RESOURCE_ASSIGNEE_PREFIX) && id !== author?.id))];
  if (!tagged.length || !ITEM_TYPES.has(targetType) || !commentId || !deps.mailRepository?.queueMail) return [];
  try {
    const loaded = project ? { project, settings } : await readProject(deps, { projectId, tenantId });
    const holders = await linkHoldersForItem(deps, { itemId: targetId, project: loaded.project, projectId, settings: loaded.settings, tenantId });
    const names = targetNames(findItem(loaded.project, targetId));
    const sent = [];
    for (const holder of holders.filter((entry) => tagged.includes(entry.assigneeId))) {
      const token = generateAccessToken();
      await deps.accessRepository.issueLinkToken({
        createdBy: `mention:${String(author?.id ?? '').slice(0, 100)}`, email: holder.email, now: nowFor(deps), purpose: 'mention', tenantId, tokenHash: hashAccessToken(token),
      });
      const mention = buildMentionNotification({
        commenter: { id: author?.id ?? '', name: author?.name || 'Someone on the project', timezone: 'UTC' },
        frontendAppUrl: deps.frontendAppUrl,
        html,
        mentionedUser: { email: holder.email, id: holder.assigneeId, name: holder.name },
        project: { id: projectId, name: loaded.project.name ?? 'Project' },
        target: { ...names, fullSpan: extractMentionSpans(html).find((span) => span.userId === holder.assigneeId)?.fullSpan ?? '', id: targetId, type: targetType },
      });
      mention.url = `${buildAccessLinkUrl({ frontendAppUrl: deps.frontendAppUrl, token })}/projects/${encodeURIComponent(projectId)}?item=${encodeURIComponent(targetId)}`;
      // One email per comment and person: the queue skips a second with the same target.
      if (await queueMentionEmail({ mailRepository: deps.mailRepository, mention, targetId: commentId })) sent.push(holder.assigneeId);
    }
    return sent;
  } catch (error) {
    logBackendError({
      context: buildOperationLogContext('access.notifyLinkHolderMentions', { projectId, targetId, targetType, tenantId }),
      error,
      level: 'warn',
      message: 'Tagged link holders could not be emailed; the comment was saved.',
    });
    return [];
  }
}
