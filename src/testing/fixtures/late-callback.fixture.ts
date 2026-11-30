import { test } from "bun:test";

test("the last test leaves a callback that fires after its body", () => {
  setTimeout(() => void fetch("https://example.com/late-callback").catch(() => {}), 0);
});
