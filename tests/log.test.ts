import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "../src/audit";
import { redact } from "../src/log";

/**
 * 假凭据由片段拼出来，避免测试文件里出现一整段像真 key 的字符串。
 * 每个用例断言两点：留下占位符，原文消失。
 */
const token = "abc123def456ghi789";
const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"].join(".");

describe("redact", () => {
  test("键值赋值", () => {
    const out = redact(`export API_KEY=${token}`);
    expect(out).toBe("export API_KEY=<redacted>");
  });

  test("Authorization: Bearer", () => {
    const out = redact(`curl -H "Authorization: Bearer ${token}"`);
    expect(out).toContain("<redacted>");
    expect(out).not.toContain(token);
  });

  test("JWT", () => {
    const out = redact(`Authorization: ${jwt}`);
    expect(out).toBe("Authorization: <redacted>");
  });

  test("AWS AKIA", () => {
    const out = redact(`aws_access_key_id=${"AKIA"}${"IOSFODNN7EXAMPLE"}`);
    expect(out).not.toContain("IOSFODNN7EXAMPLE");
    expect(out).toContain("<redacted>");
  });

  test("Slack token", () => {
    const slack = `${"xoxb"}-${"1234567890-abcdefghijkl"}`;
    const out = redact(`slack ${slack}`);
    expect(out).toBe("slack <redacted>");
  });

  test("GitHub fine-grained PAT", () => {
    const pat = `${"github_pat_"}_${"11ABCDEFG0123456789_abcdefghijklmnop"}`;
    const out = redact(`clone ${pat}`);
    expect(out).toBe("clone <redacted>");
  });

  test("私钥块整段替换", () => {
    const body = "MIIEowIBAAKCAQEA0000";
    const pem = `-----BEGIN ${"RSA PRIVATE KEY-----\n"}${body}\n-----END RSA PRIVATE KEY-----`;
    const out = redact(`cat key\n${pem}\ndone`);
    expect(out).not.toContain(body);
    expect(out).toContain("<redacted>");
    expect(out).toContain("done");
  });

  test("URL 查询凭据只脱敏值，后续参数保留", () => {
    expect(redact(`GET /cb?token=${token}&page=2`)).toBe("GET /cb?token=<redacted>&page=2");
    expect(redact(`GET /cb?key=${token}`)).toBe("GET /cb?key=<redacted>");
  });

  test("普通文本原样返回", () => {
    for (const text of ["git status", "✏️ edit src/router.ts", "测试通过 12 个"]) expect(redact(text)).toBe(text);
  });
});

describe("AuditLog", () => {
  test("detail 在唯一写出口脱敏", () => {
    const dir = mkdtempSync(join(tmpdir(), "pisa-audit-"));
    try {
      const audit = new AuditLog(dir);
      const entry = audit.append({
        actor: "u1",
        action: "dispatch",
        target: "t_1",
        ok: true,
        detail: `Authorization: Bearer ${token}`,
      });
      expect(entry.detail).toBe("Authorization: Bearer <redacted>");
      expect(audit.recent(1)[0]!.detail).toBe("Authorization: Bearer <redacted>");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
