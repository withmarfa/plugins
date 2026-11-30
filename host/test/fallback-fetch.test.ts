import { afterEach, expect, it, vi } from "vitest";

const origin = "http://localhost:1234";
const url = `${origin}/connectors/test/state`;

async function fallback(base: typeof fetch): Promise<typeof fetch> {
  vi.stubEnv("MARFA_API_URL", origin);
  vi.stubGlobal("fetch", base);
  vi.resetModules();
  await import("../sandbox/prelude.ts");
  return globalThis.fetch;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("preserves redirect policy and every ordinary JSON key across a state save", async () => {
  const problems = { ["__proto__"]: "condition" };
  const wrapped = await fallback(async (input, init) => {
    const request = new Request(input, init);
    expect(request.redirect).toBe("error");
    expect(request.headers.has("content-length")).toBe(false);
    const wire = (await request.json()) as { problems: Record<string, string> };
    expect(Object.keys(wire.problems)).toEqual(["__proto__", "host.sandbox"]);
    return Response.json(wire);
  });
  const body = JSON.stringify({ problems });
  const response = await wrapped(
    new Request(url, {
      method: "PUT",
      body,
      redirect: "error",
      headers: { "content-length": String(Buffer.byteLength(body)) },
    }),
  );
  expect(await response.json()).toEqual({ problems });
});

it("forwards a non-JSON state body byte for byte", async () => {
  const bytes = Uint8Array.of(0xff, 0xfe, 0);
  const wrapped = await fallback(async (input, init) => {
    expect(
      new Uint8Array(await new Request(input, init).arrayBuffer()),
    ).toEqual(bytes);
    return new Response(null, { status: 400 });
  });
  expect((await wrapped(url, { method: "PUT", body: bytes })).status).toBe(400);
});
