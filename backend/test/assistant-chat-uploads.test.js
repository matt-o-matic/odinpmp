import assert from 'node:assert/strict';
import test from 'node:test';

import JSZip from 'jszip';
import request from 'supertest';

import { createApp } from '../src/app.js';
import { createTokenService } from '../src/lib/auth/token-service.js';
import { createInMemoryChatUploadStorage, createInMemoryChatUploadsRepository, purgeExpiredChatUploads } from '../src/modules/assistant/chat-uploads.js';
import { createInMemoryAuthRepository } from '../src/modules/auth/auth.repository.js';
import { createInMemoryProjectsRepository } from '../src/modules/projects/projects.repository.js';
import { createInMemorySessionsRepository } from '../src/modules/sessions/sessions.repository.js';
import { agentAppDeps, listen, scriptedOpenAi, waitForTurn } from './helpers/agent-test-utils.js';

// Uploads to the assistant chat: Word, Excel, PowerPoint,
// PDF, text and images are read on upload and kept 72 hours apart from the project's files; the
// assistant files one into the project when asked; project files attach by id.

function member(id, name, tenantId = 'tenant-acme', role = 'user') {
  return { authMethod: 'basic', email: `${id.replace('user-', '')}@${tenantId === 'tenant-acme' ? 'acme.com' : 'globex.com'}`, id, memberships: [{ role, tenantId }], name, passwordHash: 'unused', preferences: { twoFactorEnabled: false } };
}

async function docx(text) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('word/document.xml', `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function harness(context, steps) {
  const grace = member('user-grace', 'Grace Hopper', 'tenant-acme', 'admin');
  const ada = member('user-ada', 'Ada Lovelace');
  const authRepository = await createInMemoryAuthRepository({ disableDemoUser: true, tenants: [{ domains: ['acme.com'], id: 'tenant-acme', name: 'Acme' }], users: [grace, ada] });
  const projectRepository = createInMemoryProjectsRepository({ authRepository, seed: { projects: [{ description: '', endDate: '2026-12-15', epics: [], id: 'project-launch', name: 'Launch Readiness', rank: 1, role: 'admin', startDate: '2026-05-10', status: 'In Progress', tenantId: 'tenant-acme', updatedAt: '2026-05-12T08:30:00.000Z' }] } });
  const tokenService = createTokenService({ issuer: 'odinpmp-test', secret: 'test-secret' });
  const sessionsRepository = createInMemorySessionsRepository();
  const chatUploadsRepository = createInMemoryChatUploadsRepository();
  const chatUploadStorage = createInMemoryChatUploadStorage();
  const scripted = scriptedOpenAi({ steps });
  const app = createApp({ ...agentAppDeps(scripted), authRepository, chatUploadStorage, chatUploadsRepository, frontendAppUrl: 'http://localhost:5173/app', projectRepository, sessionsRepository, tokenService });
  const signIn = async (user, role) => {
    const token = tokenService.signSessionToken({ email: user.email, id: user.id, name: user.name, preferences: {}, role, scopes: [], tenantId: 'tenant-acme' });
    await sessionsRepository.createSession({ expiryDate: new Date(Date.now() + 3600_000), ipAddr: '127.0.0.1', locationName: 'Localhost', token, userAgent: 'test', userId: user.id });
    return `Bearer ${token}`;
  };
  const server = await listen(app);
  context.after(server.close);
  const grace_ = await signIn(grace, 'admin');
  const ada_ = await signIn(ada, 'user');
  const upload = (auth, fileName, bytes, contentType = '') => request(app).post('/api/assistant/uploads').set('Authorization', auth).send({ contentType, contentsBase64: Buffer.from(bytes).toString('base64'), fileName });
  return { ada: ada_, app, chatUploadStorage, chatUploadsRepository, grace: grace_, scripted, upload };
}

test('a Word document uploaded to the chat is read, kept apart, and filed into the project when asked', async (context) => {
  const fileCall = { args: { args: { projectId: 'project-launch', uploadId: '' }, operation: 'odin_file_chat_upload' }, name: 'odin_run' };
  const h = await harness(context, [{ calls: [fileCall] }, { text: 'Filed it in the project.' }]);

  const uploaded = await h.upload(h.grace, 'Budget memo.docx', await docx('The 2027 budget is 1.2 million.'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
  const { upload } = uploaded.body;
  assert.deepEqual([upload.kind, upload.readable, upload.filed], ['document', true, null]);
  assert.ok(Date.parse(upload.expiresAt) - Date.now() > 71 * 3600_000, 'kept for 72 hours');
  assert.equal((await request(h.app).get(`/api/assistant/uploads/${upload.id}`).set('Authorization', h.ada)).status, 404, 'nobody else reaches it');
  const listed = await request(h.app).get('/api/projects/project-launch/files?targetId=project-launch&targetType=project').set('Authorization', h.grace);
  assert.equal(listed.body.files.length, 0, 'an upload is not a project file');

  fileCall.args.args.uploadId = upload.id;
  const created = await request(h.app).post('/api/assistant/chats').set('Authorization', h.grace).send({ projectId: 'project-launch' });
  const sent = await request(h.app).post(`/api/assistant/chats/${created.body.chat.id}/messages`).set('Authorization', h.grace).send({ attachments: [{ uploadId: upload.id }], message: 'Read this and file it in the project.' });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const chat = await waitForTurn(h.app, h.grace.slice(7), created.body.chat.id);
  assert.equal(chat.run.status, 'completed', JSON.stringify(chat.run));
  const input = JSON.stringify(h.scripted.calls.responses[0].input);
  assert.match(input, /The 2027 budget is 1\.2 million\./, 'the model read the document');
  assert.match(input, new RegExp(`upload ${upload.id}`), 'and was told the upload id to file it');
  assert.equal(chat.messages.find((message) => message.role === 'user').attachments[0].name, 'Budget memo.docx');

  const filed = (await request(h.app).get('/api/projects/project-launch/files?targetId=project-launch&targetType=project').set('Authorization', h.grace)).body.files;
  assert.deepEqual(filed.map((file) => file.fileName), ['Budget memo.docx']);
  assert.equal((await request(h.app).get(`/api/assistant/uploads/${upload.id}`).set('Authorization', h.grace)).body.upload.filed.fileId, filed[0].id);
});

test('uploads take Office, PDF, text and images, and refuse the old Office formats with a hint', async (context) => {
  const h = await harness(context, []);
  const csv = await h.upload(h.grace, 'hours.csv', 'name,hours\nAda,12\n', 'text/csv');
  assert.deepEqual([csv.status, csv.body.upload?.kind], [201, 'text']);
  const png = await h.upload(h.grace, 'screen.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'), 'image/png');
  assert.deepEqual([png.status, png.body.upload?.kind], [201, 'image']);
  const legacy = await h.upload(h.grace, 'old.doc', 'binary', 'application/msword');
  assert.equal(legacy.status, 415);
  assert.match(legacy.body.error, /Save it as \.docx/);
  const exe = await h.upload(h.grace, 'tool.exe', 'MZ', 'application/octet-stream');
  assert.equal(exe.status, 415);
});

test('an upload is gone after 72 hours, and the sweep deletes it and its bytes', async (context) => {
  const h = await harness(context, []);
  const { upload } = (await h.upload(h.grace, 'notes.md', '# Notes', 'text/markdown')).body;
  h.chatUploadsRepository.rows.get(upload.id).expiresAt = new Date(Date.now() - 1000).toISOString();
  assert.equal((await request(h.app).get(`/api/assistant/uploads/${upload.id}`).set('Authorization', h.grace)).status, 404);
  assert.equal(await purgeExpiredChatUploads({ chatUploadStorage: h.chatUploadStorage, chatUploadsRepository: h.chatUploadsRepository }), 1);
  assert.equal(h.chatUploadStorage.objects.size, 0);
  assert.equal(h.chatUploadsRepository.rows.size, 0);
});

test('a project file attached to a message reaches the model as its text', async (context) => {
  const h = await harness(context, [{ text: 'Got it.' }]);
  const saved = await request(h.app).post('/api/projects/project-launch/files').set('Authorization', h.grace)
    .send({ fileContentsBase64: Buffer.from('Cutover is on Nov 3.').toString('base64'), fileDescription: '', fileName: 'plan.txt', fileType: 'text/plain', targetId: 'project-launch', targetType: 'project' });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const created = await request(h.app).post('/api/assistant/chats').set('Authorization', h.grace).send({ projectId: 'project-launch' });
  const sent = await request(h.app).post(`/api/assistant/chats/${created.body.chat.id}/messages`).set('Authorization', h.grace)
    .send({ attachments: [{ fileId: saved.body.file.id, mimeType: 'text/plain', name: 'plan.txt', size: 20 }], message: 'When is cutover?' });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const chat = await waitForTurn(h.app, h.grace.slice(7), created.body.chat.id);
  const attachment = chat.messages.find((message) => message.role === 'user').attachments[0];
  assert.equal(attachment.fileId, saved.body.file.id);
  assert.equal(attachment.projectId, 'project-launch');
  const input = JSON.stringify(h.scripted.calls.responses[0].input);
  assert.match(input, /Cutover is on Nov 3\./);
  assert.match(input, new RegExp(`project file ${saved.body.file.id}`));

  const general = await request(h.app).post('/api/assistant/chats').set('Authorization', h.grace).send({ projectId: null });
  const refused = await request(h.app).post(`/api/assistant/chats/${general.body.chat.id}/messages`).set('Authorization', h.grace)
    .send({ attachments: [{ fileId: saved.body.file.id, name: 'plan.txt' }], message: 'Read it.' });
  assert.equal(refused.status, 400, 'a chat without a project takes no project files');
});
