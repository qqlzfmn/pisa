import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "../src/audit";
import { redact } from "../src/log";

/** 运行时拼出的假凭据：源码里不出现像真密钥的字面量 */
const fake = (prefix: string, n: number): string =>
  prefix + Array.from({ length: n }, (_, i) => String.fromCharCode(65 + (i % 26))).join("");

const JWT_HEADER = fake("eyJ", 20);

describe("redact", () => {
  test("Bearer 令牌被替换", () => {
    const line = 'curl -H "Authorization: Bearer ' + fake("", 16) + '"';
    expect(redact(line)).toBe('curl -H "Authorization: Bearer <redacted>"');
  });

  test("AWS 访问密钥被替换", () => {
    const line = "aws_access_key_id=" + fake("AKIA", 16);
    expect(redact(line)).toBe("aws_access_key_id=<redacted>");
  });

  test("JWT 被替换", () => {
    const jwt = [JWT_HEADER, fake("", 20), fake("", 20)].join(".");
    expect(redact(`Authorization: ${jwt}`)).toBe("Authorization: <redacted>");
  });

  test("URL 查询串里的凭据只替换值，其余参数保留", () => {
    const url = "curl /cb?token=" + fake("", 12) + "&page=2";
    expect(redact(url)).toBe("curl /cb?token=<redacted>&page=2");
    expect(redact("curl /cb?key=abc123")).toBe("curl /cb?key=<redacted>");
  });

  test("私钥块被整体替换", () => {
    const begin = "-----BEGIN " + "RSA PRIVATE KEY-----";
    const end = "-----END " + "RSA PRIVATE KEY-----";
    const pem = [begin, fake("", 16), end, "after"].join("\n");
    expect(redact(pem)).toBe("<redacted-private-key>\nafter");
  });

  test("Slack 与 GitHub 细粒度令牌被替换", () => {
    expect(redact(fake("xoxb-", 12))).toBe("<redacted>");
    expect(redact(fake("github_pat_", 25))).toBe("<redacted>");
  });

  test("普通文本原样返回", () => {
    expect(redact("git status --short")).toBe("git status --short");
    expect(redact("改了 out.txt，测试通过")).toBe("改了 out.txt，测试通过");
  });
});

describe("AuditLog", () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  test("detail 落库前脱敏", () => {
    dir = mkdtempSync(join(tmpdir(), "pisa-audit-"));
    const audit = new AuditLog(dir);
    audit.append({
      actor: "u1",
      action: "dispatch",
      target: "t_1",
      ok: true,
      detail: 'curl -H "Authorization: Bearer ' + fake("", 16) + '"',
    });
    expect(audit.recent().at(-1)?.detail).toBe('curl -H "Authorization: Bearer <redacted>"');
  });
});
