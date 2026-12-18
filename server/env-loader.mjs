import { loadEnvFile } from 'node:process';

// Import before runtime.mjs snapshots configuration. Node preserves existing keys,
// including empty strings. Never resolve against the caller's working directory.
if (process.env.STAGEDESK_SKIP_DOTENV !== '1') {
  try {
    loadEnvFile(new URL('../.env', import.meta.url));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
