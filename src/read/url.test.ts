import { describe, expect, test } from "bun:test";
import { checkReadUrl, httpUrl, isPrivateHost } from "./url.ts";

describe("httpUrl", () => {
  test("an absolute http or https URL comes back trimmed", () => {
    expect(httpUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(httpUrl("  http://example.com  ")).toBe("http://example.com");
  });
  test.each(["", "   ", "nonsense", "example.com/a", "file:///tmp/x", "ftp://example.com/x", "javascript:alert(1)", "https://"])(
    "%p is not one",
    (text) => {
      expect(httpUrl(text)).toBeNull();
    },
  );
});

describe("checkReadUrl", () => {
  test("an ordinary public URL passes in its serialized form", () => {
    expect(checkReadUrl("  https://example.com/a?b=1 ")).toEqual({ ok: true, url: "https://example.com/a?b=1" });
    expect(checkReadUrl("http://example.com")).toEqual({ ok: true, url: "http://example.com/" });
    expect(checkReadUrl("https://x.test/page")).toEqual({ ok: true, url: "https://x.test/page" });
  });

  test("the serialized form leaves no host for another parser to find", () => {
    expect(checkReadUrl("http://example.com\\@127.0.0.1/")).toEqual({ ok: true, url: "http://example.com/@127.0.0.1/" });
  });

  test.each(["https://[2606:4700:4700::1111]/", "https://docs.python.org/3/", "https://sub.example.co.uk/x", "https://my-site.example/", "https://foo.invalid/"])(
    "%p is public",
    (url) => {
      expect(checkReadUrl(url).ok).toBe(true);
    },
  );

  test.each(["", "nonsense", "example.com/a", "file:///etc/passwd", "ftp://example.com/", "javascript:alert(1)", "gopher://127.0.0.1/"])("%p is not-http", (url) => {
    expect(checkReadUrl(url)).toEqual({ ok: false, reason: "not-http" });
  });

  test.each(["http://user:pw@example.com/", "https://user@example.com/", "https://:secret@example.com/"])("%p carries credentials", (url) => {
    expect(checkReadUrl(url)).toEqual({ ok: false, reason: "credentials" });
  });

  test.each([
    "http://2130706433/",
    "http://0x7f000001/",
    "http://0177.0.0.1/",
    "http://127.1/",
    "http://127.0.0.1./",
    "http://[::ffff:127.0.0.1]/",
    "http://[::1]:8080/",
    "http://[::]/",
    "http://LOCALHOST./",
    "http://localhost:3000/",
    "http://api.localhost/",
    "http://intranet/",
    "http://0.0.0.0/",
    "http://[64:ff9b::7f00:1]/",
    "http://[2002:c0a8:101::1]/",
    "http://[::127.0.0.1]/",
    "http://ⓛocalhost/",
  ])("%p is private", (url) => {
    expect(checkReadUrl(url)).toEqual({ ok: false, reason: "private-host" });
  });
});

describe("isPrivateHost", () => {
  test.each([
    "localhost",
    "localhost.",
    "a.b.localhost",
    "intranet",
    "0.0.0.0",
    "127.0.0.1",
    "::",
    "::1",
    "[::1]",
    "febf::1",
    "ff02::1",
    "::ffff:7f00:1",
    "::ffff:0:a00:1",
    "64:ff9b::a9fe:a9fe",
    "2002:a00:1::",
    "2130706433",
    "0x7f.1",
    "",
    "bad host",
    "example.com@127.0.0.1",
  ])("%p is private", (host) => {
    expect(isPrivateHost(host)).toBe(true);
  });

  test.each([
    "example.com",
    "example.com.",
    "x.test",
    "foo.example",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
    "64:ff9b::808:808",
    "2002:808:808::1",
    "localhost.example.com",
    "local.example.com",
  ])("%p is public", (host) => {
    expect(isPrivateHost(host)).toBe(false);
  });
});
