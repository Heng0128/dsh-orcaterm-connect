/**
 * credentials.js 单元测试。
 *
 * 覆盖：
 *   - parseRawCookieEntry 的新旧两种形态
 *   - harvestDesktopCookies 对临时目录的兼容性（通过 LOCALAPPDATA 覆盖候选路径）
 *
 * 运行：node test/credentials.test.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildConsoleCookie, harvestDesktopCookies, parseRawCookieEntry } from "../credentials.js";

let checks = 0;

function ok(cond, label) {
  checks += 1;
  assert.ok(cond, label);
}

function eq(actual, expected, label) {
  checks += 1;
  assert.deepEqual(actual, expected, label);
}

// 1) 新形态：raw_cookie + domain.Suffix
{
  const parsed = parseRawCookieEntry({
    raw_cookie: "uin=998877; Path=/; Domain=orcaterm.com; Expires=Wed, 01 Jan 2030 00:00:00 GMT",
    domain: { Suffix: "orcaterm.com" },
    path: ["/"],
    expires: { AtUtc: "2030-01-01T00:00:00Z" },
  });
  ok(parsed, "新形态应解析成功");
  eq(parsed.name, "uin", "新形态 name");
  eq(parsed.value, "998877", "新形态 value");
  eq(parsed.domain, "orcaterm.com", "新形态 domain 取 Suffix");
}

// 2) 新形态：域名只从 raw_cookie 的 Domain= 解析
{
  const parsed = parseRawCookieEntry({
    raw_cookie: "skey=abc=def; Path=/; Domain=.cloud.tencent.com; Expires=...",
  });
  ok(parsed, "无 Suffix 时也应解析成功");
  eq(parsed.name, "skey", "Domain 回退 name");
  eq(parsed.value, "abc=def", "Domain 回退 value（含 =）");
  eq(parsed.domain, ".cloud.tencent.com", "Domain 回退 domain");
}

// 3) 旧形态
{
  const parsed = parseRawCookieEntry({ name: "p_skey", value: "xyz", domain: "tencent.com" });
  ok(parsed, "旧形态应解析成功");
  eq(parsed, { name: "p_skey", value: "xyz", domain: "tencent.com" }, "旧形态结果");
}

// 4) 无法解析的输入
eq(parseRawCookieEntry(null), null, "null → null");
eq(parseRawCookieEntry({}), null, "空对象 → null");
eq(parseRawCookieEntry({ raw_cookie: "garbage" }), null, "无等号的 raw_cookie → null");

// 5) harvestDesktopCookies：新形态临时目录
{
  const tmp = mkdtempSync(join(tmpdir(), "cred-new-"));
  const dir = join(tmp, "com.orcaterm-desktop.app");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".cookies"), JSON.stringify([
    { raw_cookie: "uin=998877; Path=/; Domain=orcaterm.com; Expires=...", domain: { Suffix: "orcaterm.com" } },
    { raw_cookie: "skey=skeyval; Path=/; Domain=orcaterm.com; Expires=...", domain: { Suffix: "orcaterm.com" } },
    { raw_cookie: "p_skey=pskeyval; Path=/; Domain=orcaterm.com; Expires=...", domain: { Suffix: "orcaterm.com" } },
    { raw_cookie: "__Secure-ot_session=sessval; Path=/; Domain=orcaterm.ai; Expires=...", domain: { Suffix: "orcaterm.ai" } },
  ]));

  const prev = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = tmp;
  try {
    const result = await harvestDesktopCookies();
    ok(result, "临时目录应解析出凭证");
    eq(result.uin, "998877", "harvest uin");
    eq(result.skey, "skeyval", "harvest skey");
    eq(result.p_skey, "pskeyval", "harvest p_skey");
    eq(result.session, "sessval", "harvest session");
    eq(result.names, ["__Secure-ot_session", "p_skey", "skey", "uin"], "harvest names");
  } finally {
    if (prev === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prev;
    rmSync(tmp, { recursive: true, force: true });
  }
}

// 6) harvestDesktopCookies：旧形态 + { cookies: [...] } 包装
{
  const tmp = mkdtempSync(join(tmpdir(), "cred-old-"));
  const dir = join(tmp, "com.orcaterm-desktop.app");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".cookies"), JSON.stringify({
    cookies: [
      { name: "uin", value: "111", domain: "cloud.tencent.com" },
      { name: "skey", value: "222", domain: "cloud.tencent.com" },
    ],
  }));

  const prev = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = tmp;
  try {
    const result = await harvestDesktopCookies();
    ok(result, "旧形态临时目录应解析出凭证");
    eq(result.uin, "111", "旧形态 harvest uin");
    eq(result.skey, "222", "旧形态 harvest skey");
  } finally {
    if (prev === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prev;
    rmSync(tmp, { recursive: true, force: true });
  }
}

// 7) harvestDesktopCookies：无 .cookies 时返回 null
{
  const tmp = mkdtempSync(join(tmpdir(), "cred-empty-"));
  const prev = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = tmp;
  try {
    eq(await harvestDesktopCookies(), null, "无 .cookies → null");
  } finally {
    if (prev === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prev;
    rmSync(tmp, { recursive: true, force: true });
  }
}

// 8) buildConsoleCookie 保留合法值，但拒绝所有 C0/C1 控制字符。
{
  eq(buildConsoleCookie({ uin: "123", skey: "abc=def", p_skey: "xyz" }), "uin=123; skey=abc=def; p_skey=xyz", "合法控制台 Cookie 应保持");
  eq(buildConsoleCookie({}), "", "空控制台凭证应返回空串");
  for (const field of ["uin", "skey", "p_skey"]) {
    for (const control of ["\r", "\n", "\0", "\x01", "\x1f", "\x7f", "\x85", "\x9f"]) {
      assert.throws(() => buildConsoleCookie({ [field]: `value${control}X-Evil: yes` }), /非法控制字符/);
      checks += 1;
    }
  }
}

console.log(`CRED TESTS PASSED (${checks} checks)`);
