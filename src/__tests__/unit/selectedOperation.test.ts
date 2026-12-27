import { describe, expect, test } from "bun:test";
import { parse } from "graphql";

import { selectOperation } from "lib/graphql/selectedOperation";

const names = (query: string, operationName?: string) => {
  const { operation, fields, hasFragments } = selectOperation(
    parse(query),
    operationName,
  );
  return {
    operation: (operation?.operation as string | undefined) ?? null,
    fields: fields.map((field) => field.name.value),
    hasFragments,
  };
};

describe("selectOperation", () => {
  test("picks the only operation", () => {
    expect(names("mutation { a b }")).toEqual({
      operation: "mutation",
      fields: ["a", "b"],
      hasFragments: false,
    });
  });

  test("picks the operation named by operationName, not the first", () => {
    expect(names("query Q { x } mutation M { y }", "M")).toEqual({
      operation: "mutation",
      fields: ["y"],
      hasFragments: false,
    });
  });

  test("picks nothing when several operations are unnamed by the request", () => {
    expect(names("query Q { x } mutation M { y }").operation).toBeNull();
  });

  test("collects fields through inline fragments and nested spreads", () => {
    expect(
      names(
        "mutation { a ... on Mutation { b ...F } } fragment F on Mutation { c ...G } fragment G on Mutation { d }",
      ),
    ).toEqual({
      operation: "mutation",
      fields: ["a", "b", "c", "d"],
      hasFragments: true,
    });
  });
});
