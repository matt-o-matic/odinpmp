import { previewKindOf } from './file-preview.js';
import { saveBlob, saveUrl } from './project-files.js';

const officeApps = {
  doc: 'Word', docx: 'Word', ppt: 'PowerPoint', pptx: 'PowerPoint', xls: 'Excel', xlsx: 'Excel',
};

export function officeExtension(file) {
  if (previewKindOf(file) !== 'office') return '';
  const suffix = /\.(docx?|pptx?|xlsx?)$/i.exec(file.fileName)?.[1]?.toLowerCase();
  return suffix ?? '';
}

export const officeApp = (file) => officeApps[officeExtension(file)] ?? '';
export const browserOffice = (file) => officeExtension(file).length === 4;

export function portalFileApi(client, token) {
  return {
    getFileDownloadUrl: (_, id, options) => client.getRequirementsPortalDocumentLink(token, id, options),
    getFilePreviewUrl: (_, id) => client.getRequirementsPortalDocumentLink(token, id, { preview: true }),
    resolveTransferUrl: (url) => client.resolveTransferUrl(url),
  };
}

// All three actions use the reader's API and the version shown beside the link.
async function signedFile({ api, file, projectId, token }, { office = false, inline = false } = {}) {
  const link = await api.getFileDownloadUrl(projectId, file.id, { inline, office, version: file.version }, token);
  if (file.version && link.version && link.version !== file.version) throw new Error('This file changed. Refresh and try again.');
  return { ...link, url: api.resolveTransferUrl(link.url) };
}

export async function downloadFile(source) {
  const { api, file, token } = source;
  try {
    const link = await signedFile(source);
    saveUrl(link.url, link.fileName || file.fileName);
  } catch (error) {
    if (error.status !== 503 || !api.getFileContent) throw error;
    const { blob } = await api.getFileContent(file.id, token, { download: true, version: file.version });
    saveBlob(blob, file.fileName);
  }
}

// Office's "open for viewing" protocol takes a file URL. Never pass the URL
// pasted in the message, a portal link or a session credential to the handler.
export function officeUri(file, link) {
  const app = officeApp(file);
  const url = new URL(link.url);
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!app || (link.fileName && officeApp(link) !== app) || url.username || url.password ||
      (!local && url.protocol !== 'https:') || /[|\r\n]/.test(link.url)) {
    throw new Error('Unable to open this file in Office. Download it to open a local copy.');
  }
  return 'ms-' + app.toLowerCase() + ':ofv|u|' + url.href;
}

export async function openInOffice(source) {
  const link = await signedFile(source, { office: true });
  const anchor = document.createElement('a');
  anchor.href = officeUri(source.file, link);
  anchor.rel = 'noreferrer noopener';
  anchor.hidden = true;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}

const maxBrowserBytes = 32 * 1024 * 1024;

export async function officeBytes(source, signal) {
  const { api, file, token } = source;
  if (file.fileSize > maxBrowserBytes) throw new Error('Large file');
  let link;
  try {
    link = await signedFile(source, { inline: true });
  } catch (error) {
    if (error.status !== 503 || !api.getFileContent) throw error;
    const { blob } = await api.getFileContent(file.id, token, { version: file.version });
    if (blob.size > maxBrowserBytes) throw new Error('Large file');
    return blob.arrayBuffer();
  }
  if (link.fileSize > maxBrowserBytes) throw new Error('Large file');
  const response = await fetch(link.url, { credentials: 'omit', referrerPolicy: 'no-referrer', signal });
  if (!response.ok || Number(response.headers.get('content-length')) > maxBrowserBytes) throw new Error('Preview unavailable');
  return response.arrayBuffer();
}

// Only components and authorized link lookups register targets. Message HTML
// cannot opt itself into the toolbar by supplying an attribute.
const targets = new WeakMap();
export const registerFile = (element, source) => targets.set(element, source);
export const fileSource = (element) => targets.get(element);
export const vFileActions = {
  mounted: (element, binding) => registerFile(element, binding.value),
  updated: (element, binding) => registerFile(element, binding.value),
  unmounted: (element) => targets.delete(element),
};
