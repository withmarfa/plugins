import type { Environment } from "minijinja-js";
import { slicesAsLists, sliceNoneAsEmpty } from "./slices.js";

// MiniJinja fuel: the render's time bound, which holds the same on every
// machine.
export const templateFuel = 100_000;

export const templateCharacters = 100_000;

let loaded: Promise<typeof import("minijinja-js")> | undefined;
let engine: Environment | undefined;

export async function loadTemplates(): Promise<void> {
  loaded ??= import("minijinja-js");
  const { Environment } = await loaded;
  if (engine !== undefined) return;
  const made = new Environment();
  made.undefinedBehavior = "strict";
  made.fuel = templateFuel;
  // `none` renders as nothing, as an absent field reads in Marfa.
  made.setFinalizer((value: unknown) => (value === null ? "" : undefined));
  // The engine's one global that reads beyond the values given.
  made.removeGlobal("debug");
  engine = made;
}

export function templateNames(source: string): string[] {
  if (engine === undefined) return [];
  try {
    return engine.undeclaredVariablesInStr(slicesAsLists(source), false);
  } catch {
    return [];
  }
}

export type Rendered =
  | { readonly text: string; readonly fault?: undefined }
  | { readonly text?: undefined; readonly fault: string };

// Renders a template against the values given and nothing else: no loader, so
// `include`, `import` and `extends` find nothing, and no global reads the
// environment, a file or the network. A name the values do not hold is an
// error. A render that runs out of fuel, or gives more than
// `templateCharacters`, is cut off.
export function render(
  source: string,
  values: Readonly<Record<string, unknown>>,
): Rendered {
  if (engine === undefined)
    return { fault: "the template engine was not loaded" };
  let text: string;
  try {
    text = engine.renderStr(sliceNoneAsEmpty(source), values);
  } catch (error) {
    const kind =
      typeof error === "object" && error !== null && "kind" in error
        ? String(error.kind)
        : undefined;
    if (kind === "OutOfFuel")
      return {
        fault:
          "the template did more work than a render may, so it was cut off",
      };
    const message = error instanceof Error ? error.message : String(error);
    return { fault: message.split("\n")[0] ?? message };
  }
  // A character is one or two UTF-16 code units, so only text between the
  // bound and twice it needs counting.
  const over =
    text.length > templateCharacters &&
    (text.length > 2 * templateCharacters ||
      characters(text) > templateCharacters);
  if (over)
    return {
      fault: `the template gave more than ${templateCharacters.toLocaleString("en-US")} characters, so it was cut off`,
    };
  return { text };
}

function characters(text: string): number {
  let count = 0;
  for (let at = 0; at < text.length; at += 1) {
    const unit = text.charCodeAt(at);
    const pair =
      unit >= 0xd800 && unit <= 0xdbff && at + 1 < text.length
        ? text.charCodeAt(at + 1)
        : 0;
    if (pair >= 0xdc00 && pair <= 0xdfff) at += 1;
    count += 1;
  }
  return count;
}
