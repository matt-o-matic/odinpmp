const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

// Where the consent page says the authorization code goes. A loopback callback can belong to
// any application on the person's computer, and any of them can give a public client ID, so
// Odin names the client only as the name it gives. An HTTPS callback shows its exact host.
export function describeConsentDestination({ name, redirectUri }) {
  const url = new URL(redirectUri);
  const clientName = name || 'this client';
  if (LOOPBACK_HOSTS.includes(url.hostname)) {
    return {
      local: true,
      destination: `Return to an application on this computer that calls itself ${clientName} (${url.origin})`,
      warning: `Odin cannot verify which application on this computer this is. Connect only if you started this connection from ${clientName} yourself.`,
    };
  }
  return { local: false, destination: `Return to ${url.host}`, warning: '' };
}
