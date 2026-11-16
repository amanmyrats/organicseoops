// D458: agent-authored Turkish is trusted for production without per-string human review.
export function reviewedText(dictionary: Readonly<Record<string, string>>, text: string): string {
  return dictionary[text] ?? text;
}
