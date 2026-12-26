const whitespace = /\s+/g;

export function normalizeWhitespace(text: string): string {
  return text.trim().replace(whitespace, " ");
}
