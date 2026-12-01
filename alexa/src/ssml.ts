const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

/** Make text safe inside Alexa speech, which is XML. */
export function escapeSsml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ENTITIES[char]);
}
