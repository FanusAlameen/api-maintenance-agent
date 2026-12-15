import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const defaultDatabasePath = fileURLToPath(new URL('../data/agent.sqlite', import.meta.url));

const configuration = z.object({
  HOST: z.enum(['127.0.0.1', '::1']).default('127.0.0.1'),
  PORT: z.string().regex(/^\d+$/).transform(Number)
    .pipe(z.number().int().min(1).max(65535)).default(3000),
  DATABASE_PATH: z.string().trim().min(1).default(defaultDatabasePath),
});

export function readConfig(env = process.env) {
  const result = configuration.safeParse(env);
  if (!result.success) {
    const fields = result.error.issues.map((issue) => issue.path.join('.'));
    throw new Error(`Invalid configuration: ${fields.join(', ')}`);
  }

  const { HOST: host, PORT: port, DATABASE_PATH: databasePath } = result.data;
  return { host, port, databasePath };
}
