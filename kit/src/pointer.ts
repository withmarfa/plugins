export function pointerNames(pointer: unknown): string[] {
  if (typeof pointer !== "string" || !pointer.startsWith("/")) return [];
  return pointer
    .slice(1)
    .split("/")
    .map((name) => name.replaceAll("~1", "/").replaceAll("~0", "~"));
}
