import { normalizeWhitespace } from "./lib/impl";

export function issueTitle(subject: string): string {
  return normalizeWhitespace(subject) || "Untitled issue";
}
