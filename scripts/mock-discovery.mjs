// Smoke tests boot without contacting the shared identity service.
const issuer = 'https://auth.aranlucas.workers.dev/api/auth';
Object.defineProperty(globalThis, 'fetch', {
  value: (input) => {
    if (String(input) !== issuer + '/.well-known/openid-configuration') {
      throw new Error('Unexpected smoke test fetch');
    }
    return Promise.resolve(
      Response.json({
        issuer,
        authorization_endpoint: issuer + '/authorize',
        token_endpoint: issuer + '/token',
        jwks_uri: issuer + '/jwks',
        id_token_signing_alg_values_supported: ['RS256'],
      }),
    );
  },
});
