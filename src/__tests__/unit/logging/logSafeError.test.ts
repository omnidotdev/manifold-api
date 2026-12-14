import { describe, expect, test, spyOn } from "bun:test";

import { DrizzleQueryError } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { createSchema, createYoga } from "graphql-yoga";

import { logSafeError, logSafeStack, safeYogaLogger } from "lib/logging/logSafeError";

const SECRET = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

const failedQuery = (cause = new Error("deadlock detected")) =>
  new DrizzleQueryError('select "id" from "api_token" where "token_hash" = $1', [SECRET], cause);

describe("logSafeError", () => {
  test("never logs a failed query's parameters", () => {
    const logged = logSafeError(failedQuery());

    expect(logged).toBe("failed query: deadlock detected");
    expect(logged).not.toContain(SECRET);
  });

  test("recognizes a failed query through its GraphQL error", () => {
    const error = new GraphQLError(failedQuery().message, {
      originalError: failedQuery(),
    });

    expect(logSafeError(error)).toBe("failed query: deadlock detected");
  });

  test("names any other error by its message", () => {
    expect(logSafeError(new TypeError("boom"))).toBe("TypeError: boom");
    expect(logSafeError("thrown string")).toBe("unknown error");
  });
});

describe("logSafeStack", () => {
  test("never logs a failed query's own stack, only its driver error's", () => {
    const cause = new Error("deadlock detected");
    const error = failedQuery(cause);

    expect(logSafeStack(error)).toBe(cause.stack);
    expect(logSafeStack(error) ?? "").not.toContain(SECRET);
  });

  test("keeps any other error's stack", () => {
    const error = new TypeError("boom");

    expect(logSafeStack(error)).toBe(error.stack);
    expect(logSafeStack("thrown string")).toBeUndefined();
  });
});

describe("safeYogaLogger", () => {
  test("never logs the parameters of a failed query Yoga masks", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});

    const yoga = createYoga({
      schema: createSchema({
        typeDefs: "type Query { apiToken: String }",
        resolvers: {
          Query: {
            apiToken: () => {
              throw failedQuery();
            },
          },
        },
      }),
      maskedErrors: true,
      logging: safeYogaLogger,
    });

    const response = await yoga.fetch("http://localhost/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ apiToken }" }),
    });
    await response.text();

    const logged = errorSpy.mock.calls.flat().map(String).join("\n");
    errorSpy.mockRestore();

    expect(logged).toContain("failed query: deadlock detected");
    expect(logged).not.toContain(SECRET);
  });
});
