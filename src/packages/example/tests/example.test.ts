// @vitest-environment node
import { expect, test } from "vitest";
import { issueTitle } from "../index";

test("normalizes folded subjects into a single line", () => {
  expect(issueTitle("  Weekly\r\n   digest  ")).toBe("Weekly digest");
});

test("uses a fallback for blank subjects", () => {
  expect(issueTitle(" \t ")).toBe("Untitled issue");
});
