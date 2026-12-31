import { beforeAll, describe, expect, it } from "vitest";
import {
  loadTemplates,
  render,
  templateCharacters,
  templateNames,
} from "../src/template.js";

beforeAll(async () => {
  await loadTemplates();
});

describe("rendering a mapping's template", () => {
  it("renders the values given, and none as nothing", () => {
    expect(render("{{ a | upper }}-{{ b }}", { a: "x", b: null })).toEqual({
      text: "X-",
    });
  });

  it("counts characters as Marfa does, so a surrogate pair is one", () => {
    const emoji = "\u{1F600}";
    expect(
      render("{{ e }}", { e: emoji.repeat(templateCharacters) }).text,
    ).toHaveLength(2 * templateCharacters);
    expect(
      render("{{ e }}", { e: emoji.repeat(templateCharacters + 1) }).fault,
    ).toContain("more than 100,000 characters");
  });

  it("reads no template, file or global beyond the values given", () => {
    expect(render("{% include 'other' %}", {}).fault).toContain(
      "template not found",
    );
    expect(render("{% import 'other' as o %}", {}).fault).toContain(
      "template not found",
    );
    expect(render("{{ debug() }}", {}).fault).toContain("unknown function");
    expect(render("{{ env }}", {}).fault).toContain("undefined value");
  });
});

describe("a template that takes part of a field", () => {
  const empty = { title: null, filter: null, meta: { name: null }, size: 2 };

  it("writes nothing for an empty one, however it is reached", () => {
    for (const template of [
      "{{ title[:2] }}",
      "{{- title[1:] -}}",
      "{{ title [ : : -1 ] | upper }}",
      "{{ meta.name[:size] }}",
      "{{ meta['name'][:2][:1] }}",
      "{% set t = title %}{{ t[:2] }}",
      "{% for c in (title)[:2] %}{{ c }}{% endfor %}",
      "{{ filter[:2] }}",
    ])
      expect(render(template, empty), template).toEqual({ text: "" });
    expect(
      render("{% if title is none %}{{ title[:2] }}none{% endif %}", empty),
    ).toEqual({ text: "none" });
  });

  it("renders the part of a value that has one, as the engine holds it", () => {
    const values = { t: "h\u00e9llo\u{1F600}", tags: ["a", "b", "c"] };
    expect(render("{{ t[-2:] }}|{{ t[::-2] }}|{{ tags[:2] }}", values)).toEqual(
      { text: "o\u{1F600}|\u{1F600}l\u00e9|['a', 'b']" },
    );
    expect(render("{{ [1.0, 2.0][:1] }}", {}).text).toBe("[1.0]");
    expect(
      render("{{ 'he' is eq t[:2] }}|{{ 'b' is in tags[:2] }}", {
        t: "hello",
        tags: ["a", "b", "c"],
      }).text,
    ).toBe("True|True");
    expect(render("{{ t[:2] }}{{ nothing[:2] }}", values).fault).toContain(
      "undefined value",
    );
  });

  it("leaves text, strings, comments and raw blocks as written", () => {
    const template =
      "x[:2] {{ 'x[:2] }}' }}{# {{ x[:2] }} #}{% raw %}{{ x[:2] }}{% endraw %}";
    expect(render(template, {})).toEqual({
      text: "x[:2] x[:2] }}{{ x[:2] }}",
    });
    expect(templateNames(template)).toEqual([]);
  });

  it("names what a slice reads, wherever in it the name stands", () => {
    for (const [template, names] of [
      ["{{ title[:2] }}", ["title"]],
      ["{{ set[:2] }}", ["set"]],
      ["{{ (title or other)[start:] | upper }}", ["other", "start", "title"]],
      ["{{ {'a': 1}.a[lo:hi:step][0] }}", ["hi", "lo", "step"]],
      ["{% set t = title %}{{ t[:t2[:1]] }}", ["t2", "title"]],
    ] as const)
      expect(templateNames(template).sort(), template).toEqual(names);
  });
});
