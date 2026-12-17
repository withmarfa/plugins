import { Pacer } from "@withmarfa/connector/pacer";

// Readwise's documented limits for one access token, a minute at a time. Every Books request counts against `books` as well as its own.
const perMinute = {
  export: 240,
  list: 20,
  save: 50,
  update: 50,
  delete: 20,
  books: 240,
  "books-read": 20,
  "books-create": 50,
  "books-update": 50,
  "books-delete": 50,
  "lists-read": 20,
  "list-create": 20,
  "list-update": 50,
  "list-delete": 20,
  "list-books": 50,
  "sessions-read": 20,
} as const;

export type Budget = keyof typeof perMinute;

const pacers = new Map<string, Pacer>();

export function pacerFor(token: string, budget: Budget): Pacer {
  const key = `${budget}\0${token}`;
  let pacer = pacers.get(key);
  if (pacer === undefined) {
    pacer = new Pacer({ perMinute: perMinute[budget] });
    pacers.set(key, pacer);
  }
  return pacer;
}
