import { route } from './shared.js';

// Account help for workspace admins (account-tools.js). A reset reaches any member of the
// workspace, so only a grant that covers every project may send one. Odin checks the admin role.
export const routes = [
  route('POST', '^/api/tenants/password-resets$', {
    body: (body) => Object.keys(body).length === 1 && (typeof body.email === 'string' || typeof body.userId === 'string'),
    project: 'none',
  }),
];
