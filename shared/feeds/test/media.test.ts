import { describe, expect, it } from "vitest";
import { mediaPictureOf, parseFeedDocument } from "../src/index.js";

const base = { href: "https://example.org/feed.xml", fromAddress: false };

function pictureOf(item: string): string | undefined {
  const parsed = parseFeedDocument(
    `<?xml version="1.0" encoding="utf-8"?><rss xmlns:media="http://search.yahoo.com/mrss/" version="2.0"><channel><title>T</title><item><title>One</title>${item}</item></channel></rss>`,
  );
  if (parsed.format !== "rss") throw new Error("not RSS");
  return mediaPictureOf(parsed.feed.items?.[0]?.media, base);
}

const guim = (width: number): string =>
  `<media:content width="${String(width)}" url="https://i.guim.co.uk/img/media/4ae5073d/master/5128.jpg?width=${String(width)}&amp;quality=85&amp;auto=format&amp;fit=max&amp;s=${String(width)}"><media:credit scheme="urn:ebu">Photograph: Getty Images</media:credit></media:content>`;

describe("an entry's picture from media:content", () => {
  it("takes the widest of one picture listed at several widths, with no medium or type", () => {
    expect(pictureOf([140, 460, 700].map(guim).join(""))).toBe(
      "https://i.guim.co.uk/img/media/4ae5073d/master/5128.jpg?width=700&quality=85&auto=format&fit=max&s=700",
    );
    expect(pictureOf([700, 140, 460].map(guim).join(""))).toContain(
      "width=700",
    );
  });

  it("takes the widest at or below 2,000 pixels, and the narrowest when all are above", () => {
    expect(pictureOf([1000, 2000, 3000].map(guim).join(""))).toContain(
      "width=2000",
    );
    expect(pictureOf([4000, 2500, 3000].map(guim).join(""))).toContain(
      "width=2500",
    );
  });

  it("takes the first of several different pictures with no widths, as WordPress lists them", () => {
    expect(
      pictureOf(
        `<media:content url="https://i0.wp.com/example.org/one.jpg?fit=1200"/><media:content url="https://i0.wp.com/example.org/two.png"/>`,
      ),
    ).toBe("https://i0.wp.com/example.org/one.jpg?fit=1200");
  });

  it("takes a New York Times picture, which names its medium and a width", () => {
    expect(
      pictureOf(
        `<media:content height="1799" medium="image" url="https://static01.nyt.com/images/2026/12/18/multimedia/a/a-mediumSquareAt3X.jpg" width="1800"></media:content><media:credit>The New York Times</media:credit>`,
      ),
    ).toBe(
      "https://static01.nyt.com/images/2026/12/18/multimedia/a/a-mediumSquareAt3X.jpg",
    );
  });

  it("takes an Independent picture, which names its type and medium and has a query after the extension", () => {
    expect(
      pictureOf(
        `<media:content url="https://static.independent.co.uk/2026/12/18/06/abc.86698809.jpg?width=1200&amp;auto=webp&amp;crop=3%3A2" type="image/jpeg" medium="image"><media:credit>PA</media:credit></media:content>`,
      ),
    ).toBe(
      "https://static.independent.co.uk/2026/12/18/06/abc.86698809.jpg?width=1200&auto=webp&crop=3%3A2",
    );
  });

  it("takes an address with no medium or type by its extension, ignoring the query and its case", () => {
    expect(
      pictureOf(`<media:content url="https://example.org/a/B.JPEG?v=1"/>`),
    ).toBe("https://example.org/a/B.JPEG?v=1");
    expect(
      pictureOf(`<media:content url="https://example.org/a.jpg.html"/>`),
    ).toBeUndefined();
    expect(
      pictureOf(`<media:content url="https://example.org/a?file=b.jpg"/>`),
    ).toBeUndefined();
    for (const extension of ["jpg", "jpeg", "png", "gif", "webp", "avif"]) {
      expect(
        pictureOf(`<media:content url="https://example.org/a.${extension}"/>`),
      ).toBe(`https://example.org/a.${extension}`);
    }
  });

  it("never takes video or audio, however it says so, or a medium that is not an image", () => {
    expect(
      pictureOf(
        `<media:content url="https://example.org/a.mp4" medium="video"/><media:content url="https://example.org/a.mp3" type="audio/mpeg"/>`,
      ),
    ).toBeUndefined();
    expect(
      pictureOf(
        `<media:content url="https://example.org/poster.jpg" medium="video"/>`,
      ),
    ).toBeUndefined();
    expect(
      pictureOf(
        `<media:content url="https://example.org/poster.jpg" type="video/mp4"/>`,
      ),
    ).toBeUndefined();
    expect(
      pictureOf(
        `<media:content url="https://example.org/a.jpg" type="text/html"/>`,
      ),
    ).toBeUndefined();
    expect(
      pictureOf(`<media:content url="https://example.org/a" medium="image"/>`),
    ).toBe("https://example.org/a");
  });

  it("passes over a video or audio and takes the picture beside it", () => {
    expect(
      pictureOf(
        `<media:content url="https://example.org/a.mp4" medium="video"/><media:content url="https://example.org/a.jpg" medium="image"/>`,
      ),
    ).toBe("https://example.org/a.jpg");
  });

  it("passes over a Gravatar, on any of its hosts", () => {
    expect(
      pictureOf(
        `<media:content url="https://0.gravatar.com/avatar/abc?s=96" medium="image"/><media:content url="https://secure.gravatar.com/avatar/def.png" type="image/png"/><media:content url="https://example.org/a.jpg"/>`,
      ),
    ).toBe("https://example.org/a.jpg");
    expect(
      pictureOf(
        `<media:content url="https://gravatar.com/avatar/abc" medium="image"/>`,
      ),
    ).toBeUndefined();
    expect(
      pictureOf(
        `<media:content url="https://notgravatar.com/avatar/abc" medium="image"/>`,
      ),
    ).toBe("https://notgravatar.com/avatar/abc");
  });

  it("looks inside media:group", () => {
    expect(
      pictureOf(
        `<media:group><media:content url="https://example.org/a.mp4" medium="video"/><media:content url="https://example.org/a.jpg" medium="image" width="800"/></media:group>`,
      ),
    ).toBe("https://example.org/a.jpg");
    expect(
      pictureOf(
        `<media:content url="https://example.org/a.jpg" width="300"/><media:group><media:content url="https://example.org/b.jpg" width="900"/></media:group>`,
      ),
    ).toBe("https://example.org/b.jpg");
  });

  it("passes over a tracking pixel and an address that is not http or https", () => {
    expect(
      pictureOf(
        `<media:content url="https://example.org/pixel.gif" width="1" height="1"/><media:content url="data:image/png;base64,AAAA" medium="image"/><media:content url="https://example.org/a.png"/>`,
      ),
    ).toBe("https://example.org/a.png");
  });

  it("falls back to a media:thumbnail, which a picture in media:content outranks", () => {
    expect(
      pictureOf(
        `<media:thumbnail url="https://example.org/t.jpg" width="100" height="100"/>`,
      ),
    ).toBe("https://example.org/t.jpg");
    expect(
      pictureOf(
        `<media:thumbnail url="https://example.org/t.jpg" width="100" height="100"/><media:content url="https://example.org/full.jpg" medium="image"/>`,
      ),
    ).toBe("https://example.org/full.jpg");
    expect(
      pictureOf(
        `<media:content url="https://example.org/a.mp4" medium="video"><media:thumbnail url="https://example.org/poster.jpg" width="320" height="180"/></media:content>`,
      ),
    ).toBe("https://example.org/poster.jpg");
  });

  it("takes a lead picture with no width over a small measured copy of it, as WordPress lists them", () => {
    expect(
      pictureOf(
        `<media:content url="https://example.org/lead.jpg"/><media:content url="https://example.org/lead-150x150.jpg" width="150"/>`,
      ),
    ).toBe("https://example.org/lead.jpg");
    expect(
      pictureOf(
        `<media:content url="https://example.org/lead.jpg" height="800"/><media:content url="https://example.org/lead-150x150.jpg" width="150" height="150"/>`,
      ),
    ).toBe("https://example.org/lead.jpg");
    expect(
      pictureOf(
        `<media:content url="https://example.org/lead.jpg"/><media:content url="https://example.org/other.jpg"/><media:content url="https://example.org/lead-150x150.jpg" width="599"/>`,
      ),
    ).toBe("https://example.org/lead.jpg");
  });

  it("does not take a picture with no width and a height under 600 as a lead", () => {
    expect(
      pictureOf(
        `<media:content url="https://example.org/lead-150x150.jpg" height="150"/><media:content url="https://example.org/mid.jpg" width="450"/>`,
      ),
    ).toBe("https://example.org/mid.jpg");
    expect(
      pictureOf(
        `<media:content url="https://example.org/lead-150x150.jpg" height="150"/><media:content url="https://example.org/lead.jpg"/><media:content url="https://example.org/mid.jpg" width="450"/>`,
      ),
    ).toBe("https://example.org/lead.jpg");
  });

  it("takes a lead picture with no width over a measured media:thumbnail under 600", () => {
    expect(
      pictureOf(
        `<media:thumbnail url="https://example.org/t.jpg" width="150" height="150"/><media:content url="https://example.org/lead.jpg"/>`,
      ),
    ).toBe("https://example.org/lead.jpg");
  });

  it("keeps a measured picture of 600 pixels or more over one with no width", () => {
    expect(
      pictureOf(
        `<media:content url="https://example.org/lead.jpg"/><media:content url="https://example.org/lead-600.jpg" width="600"/>`,
      ),
    ).toBe("https://example.org/lead-600.jpg");
  });

  it("takes the first listed of pictures at the same widest width", () => {
    expect(
      pictureOf(
        `<media:content url="https://example.org/a.jpg" width="800"/><media:content url="https://example.org/b.jpg" width="800"/>`,
      ),
    ).toBe("https://example.org/a.jpg");
    expect(
      pictureOf(
        `<media:content url="https://example.org/a.jpg" width="3000"/><media:content url="https://example.org/b.jpg" width="3000"/>`,
      ),
    ).toBe("https://example.org/a.jpg");
  });

  it("passes over a Gravatar in a media:thumbnail and on a host with a trailing dot", () => {
    expect(
      pictureOf(
        `<media:thumbnail url="https://secure.gravatar.com/avatar/abc" width="96" height="96"/>`,
      ),
    ).toBeUndefined();
    expect(
      pictureOf(
        `<media:thumbnail url="https://gravatar.com./avatar/abc" width="96" height="96"/><media:thumbnail url="https://example.org/t.jpg" width="96" height="96"/>`,
      ),
    ).toBe("https://example.org/t.jpg");
    expect(
      pictureOf(
        `<media:content url="https://0.gravatar.com./avatar/abc" medium="image"/>`,
      ),
    ).toBeUndefined();
  });

  it("takes a media:thumbnail wider than the chosen media:content, and not a narrower one", () => {
    expect(
      pictureOf(
        `<media:thumbnail url="https://example.org/t.jpg" width="1200" height="800"/><media:content url="https://example.org/c.jpg" width="800"/>`,
      ),
    ).toBe("https://example.org/t.jpg");
    expect(
      pictureOf(
        `<media:thumbnail url="https://example.org/t.jpg" width="400"/><media:content url="https://example.org/c.jpg" width="800"/>`,
      ),
    ).toBe("https://example.org/c.jpg");
    expect(
      pictureOf(
        `<media:thumbnail url="https://example.org/t.jpg" width="800"/><media:content url="https://example.org/c.jpg" width="800"/>`,
      ),
    ).toBe("https://example.org/c.jpg");
    expect(
      pictureOf(
        `<media:thumbnail url="https://example.org/t.jpg" width="1200"/><media:content url="https://example.org/c.jpg"/>`,
      ),
    ).toBe("https://example.org/c.jpg");
  });

  it("takes the widest of several media:thumbnail when there is no picture in media:content", () => {
    expect(
      pictureOf(
        `<media:thumbnail url="https://example.org/s.jpg" width="150"/><media:thumbnail url="https://example.org/l.jpg" width="900"/>`,
      ),
    ).toBe("https://example.org/l.jpg");
  });
});
