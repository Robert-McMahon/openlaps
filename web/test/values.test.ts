import assert from "node:assert/strict";
import { test } from "node:test";
import { toValues } from "../src/values.ts";

test("a value that ended is not drawn as zero", () => {
  assert.deepEqual([...toValues([84.8, null, 0])], [84.8, NaN, 0]);
});
