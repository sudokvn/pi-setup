import assert from "node:assert/strict";
import test from "node:test";
import { FetchError } from "../shared/fetch-error.ts";
import { fetchHosted } from "./hosted-fetch.ts";
import { providerFailure } from "./mcp.ts";
import { recoverFetch } from "./recovery.ts";

const failure = new FetchError("Local fetch failed", "network");
const signal = () => new AbortController().signal;

function recovery(
  overrides: Partial<Parameters<typeof recoverFetch<string>>[0]> = {},
) {
  const calls = { hosted: 0, notes: 0 };
  return {
    calls,
    run: () =>
      recoverFetch({
        signal: signal(),
        local: async () => {
          throw failure;
        },
        hosted: async () => {
          calls.hosted++;
          return "hosted content";
        },
        note: () => {
          calls.notes++;
        },
        ...overrides,
      }),
  };
}

test("local success stays local; recoverable failures emit one note and automatically recover", async () => {
  const local = recovery({ local: async () => "local content" });
  assert.equal(await local.run(), "local content");
  assert.deepEqual(local.calls, { hosted: 0, notes: 0 });
  const recovered = recovery();
  assert.equal(await recovered.run(), "hosted content");
  assert.deepEqual(recovered.calls, { hosted: 1, notes: 1 });
  const failed = recovery({
    hosted: async () => {
      throw new Error("Firecrawl quota exhausted");
    },
  });
  await assert.rejects(
    failed.run(),
    /Local attempt:.*\nHosted attempt: Firecrawl quota exhausted/,
  );
});

test("unsafe, terminal and cancelled local requests never trigger hosted work", async () => {
  for (const category of [
    "unsafe",
    "invalid",
    "cancelled",
    "unknown",
  ] as const) {
    const f = recovery({
      local: async () => {
        throw new FetchError("blocked", category);
      },
    });
    await assert.rejects(f.run());
    assert.deepEqual(f.calls, { hosted: 0, notes: 0 });
  }
  const cancelled = recovery({ signal: AbortSignal.abort() });
  await assert.rejects(cancelled.run());
  assert.deepEqual(cancelled.calls, { hosted: 0, notes: 0 });
  const auth = recovery({
    local: async () => {
      throw new FetchError("auth", "http", 403);
    },
  });
  await assert.rejects(auth.run());
  assert.deepEqual(auth.calls, { hosted: 0, notes: 0 });
});

test("hosted fetch stops on an Exa quota error without sending the URL to Firecrawl", async () => {
  const providers: string[] = [];
  const quota = providerFailure("Free tier exhausted", 429);
  await assert.rejects(
    fetchHosted(
      async ({ provider }) => {
        providers.push(provider);
        throw quota;
      },
      { url: "https://example.com" },
      signal(),
      { resolve: async () => [{ address: "93.184.216.34", family: 4 }] },
    ),
    (error) => error === quota,
  );
  assert.deepEqual(providers, ["exa"]);
});

test("quota exhaustion is distinct from temporary rate limiting", () => {
  for (const message of [
    "Free tier exhausted",
    "Free tier limit reached",
    "Monthly quota exceeded",
    "You have exceeded the free Exa MCP rate limit",
    "Insufficient credits",
  ]) {
    assert.equal(providerFailure(message, 429).kind, "billing", message);
  }
  assert.equal(
    providerFailure("Too many requests, retry later", 429).kind,
    "rate-limit",
  );
});
