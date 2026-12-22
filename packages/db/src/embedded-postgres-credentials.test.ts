import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  EMBEDDED_POSTGRES_PASSWORD_FILE_ENV as ENV,
  embeddedPostgresPassword,
  embeddedPostgresUrl,
} from "./embedded-postgres-credentials.js";

function withFile(content: string, fn: (file: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "pgpw-"));
  const file = join(dir, "pw");
  writeFileSync(file, content, { mode: 0o600 });
  try {
    fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("embeddedPostgresPassword", () => {
  it("uses the default when no file is named", () => {
    expect(embeddedPostgresPassword({})).toBe("paperclip");
    expect(embeddedPostgresUrl(54340, "paperclip", {})).toBe("postgres://paperclip:paperclip@127.0.0.1:54340/paperclip");
  });
  it("reads the file and drops the trailing newline only", () => {
    withFile("a b/c+d=\n", (file) => {
      expect(embeddedPostgresPassword({ [ENV]: file })).toBe("a b/c+d=");
      expect(embeddedPostgresUrl(1, "postgres", { [ENV]: file })).toBe(
        "postgres://paperclip:a%20b%2Fc%2Bd%3D@127.0.0.1:1/postgres",
      );
    });
  });
  it("fails closed when the named file is missing or empty, without naming the value", () => {
    expect(() => embeddedPostgresPassword({ [ENV]: "/nonexistent/pw" })).toThrow(/cannot be read \(ENOENT\)/);
    withFile("\n", (file) => {
      expect(() => embeddedPostgresPassword({ [ENV]: file })).toThrow(/file is empty/);
    });
  });
});
