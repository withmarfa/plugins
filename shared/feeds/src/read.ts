import {
  htmlToMarkdown,
  isHtml,
  NotConvertible,
  withinLimits,
} from "@withmarfa/connector/markdown";
import { DomUtils, ElementType, parseDocument } from "htmlparser2";

// What a read may hand back, serialized: about three times the largest real feed checked. A value every entry repeats, such as the feed's title, counts once per entry.
export const maxResultChars = 32 * 1024 * 1024;

export function isoOf(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}

export interface Base {
  href: string;
  // From the fetch address, which may carry a private feed's token, not a
  // declared `xml:base`.
  fromAddress: boolean;
}

// Asked of the resolver: `https:item` is absolute alone and relative against a
// base of the same scheme.
function keepsPath(reference: string, base: string): boolean {
  const origin = new URL(base);
  origin.pathname = "/";
  origin.search = "";
  origin.hash = "";
  try {
    return new URL(reference, base).href !== new URL(reference, origin).href;
  } catch {
    return true;
  }
}

// The parser reads no `xml:base` on an Atom link itself.
export function baseOf(parent: Base, declared: string | undefined): Base {
  const base = declared?.trim();
  if (base === undefined || base === "") return parent;
  try {
    return {
      href: new URL(base, parent.href).href,
      fromAddress: parent.fromAddress && keepsPath(base, parent.href),
    };
  } catch {
    return parent;
  }
}

// A link relative to the fetch path is not written: it would carry that path.
export function linkOf(
  value: string | undefined,
  base: Base,
): string | undefined {
  const reference = value?.trim();
  if (reference === undefined || reference === "") return undefined;
  if (base.fromAddress && keepsPath(reference, base.href)) return undefined;
  try {
    const url = new URL(reference, base.href);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    url.username = "";
    url.password = "";
    return url.href;
  } catch {
    return undefined;
  }
}

export function languageOf(value: string | undefined): string | undefined {
  const tag = value?.trim().replace(/_/g, "-");
  return tag !== undefined && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/.test(tag)
    ? tag
    : undefined;
}

export function textOf(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text === undefined || text === "" ? undefined : text;
}

const blockElements = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "br",
  "dd",
  "div",
  "dl",
  "dt",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "td",
  "th",
  "tr",
  "ul",
]);

type Markup = ReturnType<typeof parseDocument>["children"];

// Walked with a stack of its own, so nesting as deep as a feed can write it
// cannot overflow the call stack.
function readText(nodes: Markup): string {
  let text = "";
  const work: (Markup[number] | string)[] = [...nodes].reverse();
  for (let next = work.pop(); next !== undefined; next = work.pop()) {
    if (typeof next === "string") {
      text += next;
    } else if (next.type === ElementType.Text) {
      text += next.data;
    } else if (next.type === ElementType.CDATA) {
      text += DomUtils.textContent(next);
    } else if (next.type === ElementType.Tag) {
      if (blockElements.has(next.name)) {
        text += " ";
        work.push(" ");
      }
      for (let at = next.children.length - 1; at >= 0; at -= 1) {
        const child = next.children[at];
        if (child !== undefined) work.push(child);
      }
    }
  }
  return text;
}

type Picture = ReturnType<typeof DomUtils.getElementsByTagName>[number];

interface Reading {
  plain: string | undefined;
  marked: boolean;
  empty: boolean;
  pictures: Picture[];
}

const wrappers = new Set(["br", "div", "p", "span", "wbr"]);

function readingOf(markup: string | undefined): Reading | undefined {
  if (markup === undefined) return undefined;
  // Markup the converter refuses is not parsed either: it would build a tree
  // as large as the feed allows, and its text is left out as its Markdown is.
  if (!withinLimits(markup)) {
    return { plain: undefined, marked: true, empty: false, pictures: [] };
  }
  const { children } = parseDocument(markup, { recognizeCDATA: true });
  const plain = textOf(readText(children).replace(/\s+/g, " "));
  const pictures = DomUtils.getElementsByTagName("img", children);
  return {
    plain,
    marked: DomUtils.findOne(() => true, children) !== null,
    empty:
      plain === undefined &&
      DomUtils.findAll(
        (element) =>
          !wrappers.has(element.name) &&
          !(element.name === "img" && isTiny(element)),
        children,
      ).length === 0,
    pictures,
  };
}

export function plainOf(markup: string | undefined): string | undefined {
  return readingOf(markup)?.plain;
}

export function atomTextOf(
  text: { value?: string; type?: string } | undefined,
): string | undefined {
  return text?.type === "html" || text?.type === "xhtml"
    ? plainOf(text.value)
    : textOf(text?.value?.replace(/\s+/g, " "));
}

// A width or height of 0 or 1 pixel is a tracking pixel, not a picture.
function isTiny(picture: Picture): boolean {
  return (["width", "height"] as const).some((name) => {
    const size = /^\s*(\d+)\s*(?:px)?\s*$/i.exec(picture.attribs[name] ?? "");
    return size?.[1] !== undefined && Number(size[1]) <= 1;
  });
}

interface Counted {
  url: string;
  caption: string | undefined;
}

// The first picture whose address is an http or https link once resolved against the entry's base: one relative to the fetch path, where a private feed may carry its token, is passed over.
function countedPicture(
  reading: Reading | undefined,
  base: Base,
): Counted | undefined {
  for (const picture of reading?.pictures ?? []) {
    if (isTiny(picture)) continue;
    const url = linkOf(picture.attribs["src"], base);
    if (url === undefined) continue;
    const said = (name: string): string | undefined =>
      textOf(picture.attribs[name]?.replace(/\s+/g, " "));
    return { url, caption: said("title") ?? said("alt") };
  }
  return undefined;
}

export interface Summary {
  value: string | undefined;
  // An Atom summary of type `text` may not hold markup, and an RSS description may.
  html: boolean;
}

export interface Written {
  description: string | undefined;
  body: string | undefined;
  image_url: string | undefined;
}

export interface Images {
  enclosure: string | undefined;
  media: string | undefined;
}

interface Thumbnails {
  thumbnails?: { url?: string; width?: number; height?: number }[];
}

interface MediaContent extends Thumbnails {
  url?: string;
  type?: string;
  medium?: string;
  width?: number;
  height?: number;
}

export interface Media extends Thumbnails {
  contents?: MediaContent[];
  groups?: (Thumbnails & { contents?: MediaContent[] })[];
}

const widestPicture = 2000;

const narrowestLead = 600;

const pictureExtension = /\.(?:jpe?g|png|gif|webp|avif)$/i;

interface Candidate {
  url: string;
  width: number | undefined;
  height: number | undefined;
}

// Never a Gravatar or a tracking pixel, whichever element names it.
function pictureAt(
  address: string | undefined,
  width: number | undefined,
  height: number | undefined,
  base: Base,
):
  | { url: URL; width: number | undefined; height: number | undefined }
  | undefined {
  if ((width ?? 2) <= 1 || (height ?? 2) <= 1) return undefined;
  const link = linkOf(address, base);
  if (link === undefined) return undefined;
  const url = new URL(link);
  const host = url.hostname.replace(/\.$/, "");
  if (host === "gravatar.com" || host.endsWith(".gravatar.com")) {
    return undefined;
  }
  return { url, width, height };
}

// Never a video or audio, however the entry says so. With neither a medium nor a type, the address's extension decides.
function pictureOfContent(
  content: MediaContent,
  base: Base,
): Candidate | undefined {
  const medium = content.medium?.trim().toLowerCase() ?? "";
  const type = content.type?.trim().toLowerCase() ?? "";
  if (/^(?:video|audio)$/.test(medium) || /^(?:video|audio)\//.test(type)) {
    return undefined;
  }
  const found = pictureAt(content.url, content.width, content.height, base);
  if (found === undefined) return undefined;
  const picture =
    medium === "image" ||
    type.startsWith("image/") ||
    (medium === "" && type === "" && pictureExtension.test(found.url.pathname));
  return picture
    ? { url: found.url.href, width: found.width, height: found.height }
    : undefined;
}

function isMeasured(picture: Candidate): boolean {
  return picture.width !== undefined && picture.width > 0;
}

function isLead(picture: Candidate): boolean {
  return (
    !isMeasured(picture) &&
    (picture.height === undefined || picture.height >= narrowestLead)
  );
}

// A lead picture with no width is taken over a measured one under `narrowestLead`, because it is the original the measured one is a copy of.
function chosenOf(pictures: Candidate[]): Candidate | undefined {
  const measured = pictures.filter(isMeasured);
  const fitting = measured.filter(
    (picture) => (picture.width ?? 0) <= widestPicture,
  );
  const chosen =
    fitting.reduce<Candidate | undefined>(
      (best, picture) =>
        best === undefined || (picture.width ?? 0) > (best.width ?? 0)
          ? picture
          : best,
      undefined,
    ) ??
    measured.reduce<Candidate | undefined>(
      (best, picture) =>
        best === undefined || (picture.width ?? 0) < (best.width ?? 0)
          ? picture
          : best,
      undefined,
    ) ??
    pictures[0];
  return chosen !== undefined &&
    isMeasured(chosen) &&
    (chosen.width ?? 0) < narrowestLead
    ? (pictures.find(isLead) ?? chosen)
    : chosen;
}

// An entry's picture from its media elements: a picture in a media:content, else a media:thumbnail. An app loads `image_url` in full, so it is never a small copy when a larger is listed, and a media:thumbnail outranks a media:content only when both have widths and its own is larger.
export function mediaPictureOf(
  media: Media | undefined,
  base: Base,
): string | undefined {
  const contents = [
    ...(media?.contents ?? []),
    ...(media?.groups ?? []).flatMap((group) => group.contents ?? []),
  ];
  const pictures = contents.flatMap(
    (content) => pictureOfContent(content, base) ?? [],
  );
  const places = [
    media,
    ...(media?.contents ?? []),
    ...(media?.groups ?? []).flatMap((group) => [
      group,
      ...(group.contents ?? []),
    ]),
  ];
  const thumbnails = places
    .flatMap((place) => place?.thumbnails ?? [])
    .flatMap((thumbnail) => {
      const found = pictureAt(
        thumbnail.url,
        thumbnail.width,
        thumbnail.height,
        base,
      );
      return found === undefined
        ? []
        : { url: found.url.href, width: found.width, height: found.height };
    });
  if (pictures.length === 0) return chosenOf(thumbnails)?.url;
  return chosenOf(
    pictures.some(isMeasured)
      ? [...pictures, ...thumbnails.filter(isMeasured)]
      : pictures,
  )?.url;
}

// Added up over a feed's conversions, so a feed of many large entries is held to a share of the time its parse may take. Once spent, an entry with markup is not written this run and the next run reads the feed again.
export const conversionBudgetMs = 12_000;

export interface Converting {
  spent: number;
  readonly budget: number;
}

interface Converted {
  readonly markdown: string | undefined;
  readonly failure: "refused" | "late" | undefined;
}

// Links and pictures resolve against the entry's base, so one relative to the fetch path, where a private feed may carry its token, is left out.
function markdownOf(
  markup: string | undefined,
  base: Base,
  converting: Converting,
): Converted {
  if (markup === undefined) return { markdown: undefined, failure: undefined };
  if (converting.spent >= converting.budget && isHtml(markup)) {
    return { markdown: undefined, failure: "late" };
  }
  const started = performance.now();
  try {
    return {
      markdown: textOf(
        htmlToMarkdown(markup, {
          resolve: (reference) => linkOf(reference, base),
        }),
      ),
      failure: undefined,
    };
  } catch (error) {
    if (!(error instanceof NotConvertible)) throw error;
    return { markdown: undefined, failure: "refused" };
  } finally {
    converting.spent += performance.now() - started;
  }
}

export function contentOf(
  summary: Summary,
  content: string | undefined,
  images: Images,
  base: Base,
  converting: Converting,
  counts: Counts,
  contentIsHtml = true,
  plain?: string,
): Written | "late" {
  const reading = summary.html ? readingOf(summary.value) : undefined;
  const picture = countedPicture(reading, base);
  const text = textOf(content);
  const enclosed = linkOf(images.enclosure, base);
  const main: Converted = contentIsHtml
    ? markdownOf(text, base, converting)
    : { markdown: text, failure: undefined };
  // The content is read into a tree for its first picture only once the
  // converter has taken it: markup it refused or came too late for is the
  // largest a feed carries, and building its tree costs several times what
  // refusing it did.
  const found =
    enclosed === undefined
      ? ((contentIsHtml && main.failure === undefined
          ? countedPicture(readingOf(text), base)
          : undefined) ?? picture)
      : undefined;
  const fallback = main.markdown === undefined ? textOf(plain) : undefined;
  const summed =
    main.markdown === undefined && fallback === undefined
      ? reading?.marked === true && !reading.empty
        ? markdownOf(summary.value, base, converting)
        : { markdown: undefined, failure: undefined }
      : { markdown: undefined, failure: undefined };
  if (main.failure === "late" || summed.failure === "late") return "late";
  const body = main.markdown ?? fallback ?? summed.markdown;
  if (main.failure === "refused" && fallback !== undefined) {
    counts.substituted += 1;
  } else if (
    body === undefined &&
    (main.failure ?? summed.failure) !== undefined
  ) {
    counts.unconverted += 1;
  }
  return {
    description: summary.html
      ? (reading?.plain ?? picture?.caption)
      : textOf(summary.value),
    body,
    image_url: enclosed ?? found?.url ?? images.media,
  };
}

export interface Counts {
  unconverted: number;
  substituted: number;
  late: number;
}

// Marfa's default cap on a string property: a longer one is refused, and the entry with it.
export const maxFieldLength = 100_000;

// Taken from the start tag alone rather than a second parse of the feed.
export function channelBaseOf(text: string): string | undefined {
  const start = /<channel\b[^>]*>/.exec(text)?.[0];
  if (start === undefined) return undefined;
  const channel = DomUtils.findOne(
    (element) => element.name === "channel",
    parseDocument(start, { xmlMode: true }).children,
  );
  return channel?.attribs["xml:base"];
}
