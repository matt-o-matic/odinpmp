// Emails for password resets (auth/password-reset.js). Every placeholder is filled with escaped
// text, and the subjects have none.

export const PASSWORD_RESET_TEMPLATE_ID = 'account-password-reset-v1';
export const PASSWORD_RESET_NO_PASSWORD_TEMPLATE_ID = 'account-password-reset-no-password-v1';
export const PASSWORD_CHANGED_TEMPLATE_ID = 'account-password-changed-v1';

const STYLES = `
      .muted { color:#6b7280; font-size:13px; }
      .cta { display:inline-block; padding:10px 14px; border-radius:10px; background:#0d6efd; color:#fff !important; text-decoration:none; font-weight:600; }
    `;

export const passwordResetTemplates = {
  [PASSWORD_RESET_TEMPLATE_ID]: {
    name: 'Reset a forgotten password',
    subject: 'Reset your OdinPMP password',
    styles: STYLES,
    contents: `
      <h2 style="margin:0 0 6px; font-size:20px;">Hello {{name}}</h2>
      <p>{{intro}}</p>
      <p><a class="cta" href="{{resetUrl}}">Set a new password</a></p>
      <p class="muted">The link works once and expires in {{lifetime}}. Setting a new password signs you out on every device. If you didn’t ask for this, ignore this email and your password stays the same.</p>
    `,
  },
  [PASSWORD_RESET_NO_PASSWORD_TEMPLATE_ID]: {
    name: 'Password reset for an account without a password',
    subject: 'How to sign in to OdinPMP',
    styles: STYLES,
    contents: `
      <h2 style="margin:0 0 6px; font-size:20px;">Hello {{name}}</h2>
      <p>Someone asked to reset the password for your OdinPMP account. Your account doesn’t use an OdinPMP password, so there is nothing to reset.</p>
      <p>To sign in, open the sign-in page and choose <strong>{{signInMethod}}</strong>.</p>
      <p><a class="cta" href="{{loginUrl}}">Open the sign-in page</a></p>
      <p class="muted">If you didn’t ask for this, ignore this email.</p>
    `,
  },
  [PASSWORD_CHANGED_TEMPLATE_ID]: {
    name: 'Password changed',
    subject: 'Your OdinPMP password was changed',
    styles: STYLES,
    contents: `
      <h2 style="margin:0 0 6px; font-size:20px;">Hello {{name}}</h2>
      <p>The password for your OdinPMP account was just changed with a reset link. We signed you out on every device. Sign in again with the new password.</p>
      <p class="muted">If you didn’t do this, <a href="{{forgotUrl}}">reset your password now</a> and tell your workspace admin.</p>
    `,
  },
};
