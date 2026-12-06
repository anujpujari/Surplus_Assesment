/** Tests never touch the main database: they use their own, reset on every run. */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://webhooks:webhooks@localhost:5433/webhooks_test?schema=public';
process.env.DATABASE_URL = TEST_DATABASE_URL;
