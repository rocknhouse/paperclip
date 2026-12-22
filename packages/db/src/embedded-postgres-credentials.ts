import { readFileSync } from "node:fs";

/**
 * Password of the embedded PostgreSQL login `paperclip`.
 *
 * RocknHouse patch (RNH-3277): the instance keeps it in a file, named by
 * PAPERCLIP_EMBEDDED_PG_PASSWORD_FILE, so the default "paperclip" is not the
 * password of a long-lived instance. When the variable is set, the file must be
 * readable and not empty: there is no fallback to the default, because a quiet
 * fallback would hide a missing secret behind a login that no longer works.
 * When it is not set (a throwaway dev cluster) the default is used as before.
 * The value is never logged.
 */
export const EMBEDDED_POSTGRES_PASSWORD_FILE_ENV = "PAPERCLIP_EMBEDDED_PG_PASSWORD_FILE";
export const EMBEDDED_POSTGRES_DEFAULT_PASSWORD = "paperclip";

export function embeddedPostgresPassword(env: NodeJS.ProcessEnv = process.env): string {
  const file = env[EMBEDDED_POSTGRES_PASSWORD_FILE_ENV]?.trim();
  if (!file) return EMBEDDED_POSTGRES_DEFAULT_PASSWORD;
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code ?? "unknown";
    throw new Error(`${EMBEDDED_POSTGRES_PASSWORD_FILE_ENV} is set but the file cannot be read (${code})`);
  }
  const value = raw.replace(/[\r\n]+$/, "");
  if (!value) {
    throw new Error(`${EMBEDDED_POSTGRES_PASSWORD_FILE_ENV} is set but the file is empty`);
  }
  return value;
}

/** postgres://paperclip:<password>@127.0.0.1:<port>/<database>, password URL-encoded. */
export function embeddedPostgresUrl(
  port: number | string,
  database: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return `postgres://paperclip:${encodeURIComponent(embeddedPostgresPassword(env))}@127.0.0.1:${port}/${database}`;
}
