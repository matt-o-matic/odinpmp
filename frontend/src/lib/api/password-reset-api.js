// Password resets (/api/auth/password-reset) and the admin send (/api/tenants/password-resets).
// `request` is the client's tracked request function.
export function passwordResetMethods(request) {
  return {
    // The forgot-password steps need no session: the emailed token is the credential.
    async requestPasswordReset(email) {
      return (await request('/api/auth/password-reset/request', { body: { email }, method: 'POST', skipAuthRedirect: true })).data;
    },
    async checkPasswordReset(resetToken) {
      return (await request('/api/auth/password-reset/check', { body: { token: resetToken }, method: 'POST', skipAuthRedirect: true })).data;
    },
    async completePasswordReset(resetToken, password) {
      return (await request('/api/auth/password-reset/complete', { body: { password, token: resetToken }, method: 'POST', skipAuthRedirect: true })).data;
    },
    async sendTenantPasswordReset(payload, token) {
      return (await request('/api/tenants/password-resets', { body: payload, method: 'POST', token })).data;
    },
  };
}
