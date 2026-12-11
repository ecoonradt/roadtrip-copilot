// Load local .env file if present in route-builder via process.loadEnvFile
try {
  const metaUrl: string | undefined = import.meta.url;
  if (metaUrl && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(new URL('../.env', metaUrl));
  }
} catch (err: unknown) {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code !== 'ENOENT') {
    console.warn('[Server] Notice loading .env file:', err);
  }
}
