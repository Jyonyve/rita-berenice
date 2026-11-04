export const buildDatabaseConnectionOptions = (connectionString: string, requireSsl: boolean) => {
  if (!requireSsl) return { connectionString };
  const url = new URL(connectionString);
  // pg's URL ssl options can override the separate ssl object. Keep both consistent.
  url.searchParams.set('sslmode', 'verify-full');
  return { connectionString: url.toString(), ssl: { rejectUnauthorized: true } };
};
