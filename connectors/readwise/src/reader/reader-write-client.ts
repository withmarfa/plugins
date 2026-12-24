import { ReaderClient, endpoint } from "../readwise.js";
import type { Budget } from "../pacing.js";
import {
  journaled,
  sendWrite,
  unreadable,
  type Method,
  type WriteVendor,
  type Written,
} from "../write-http.js";
export type ReaderBody = Record<string, string | string[] | number>;

export class ReaderWriteClient extends ReaderClient {
  private readonly writeBase: string;
  private readonly vendor: WriteVendor;
  constructor(base: string, token: string, signal: AbortSignal) {
    super(base, token, signal);
    this.writeBase = endpoint(base);
    this.vendor = { name: "Reader", token, signal, reach: this.reach };
  }
  /** `made` is false where Reader already held what the save names. */
  async save(body: ReaderBody): Promise<{ id: string; made: boolean }> {
    const written = await journaled(
      "Reader",
      this.write("save", "POST", "save/", body),
    );
    return { id: identityOf(written), made: written.status === 201 };
  }
  async update(id: string, body: ReaderBody): Promise<void> {
    const path = `update/${encodeURIComponent(id)}/`;
    const written = await this.write("update", "PATCH", path, body);
    if (identityOf(written) !== id) throw unreadable("Reader");
  }
  async delete(id: string): Promise<void> {
    await this.write("delete", "DELETE", `delete/${encodeURIComponent(id)}/`);
  }
  private write(
    budget: Budget,
    method: Method,
    path: string,
    body?: ReaderBody,
  ): Promise<Written> {
    return sendWrite(
      this.vendor,
      budget,
      method,
      new URL(path, this.writeBase),
      body,
    );
  }
}

function identityOf({ body }: Written): string {
  if (
    typeof body !== "object" ||
    body === null ||
    !("id" in body) ||
    typeof body.id !== "string" ||
    body.id.length === 0 ||
    body.id.length > 512
  )
    throw unreadable("Reader");
  return body.id;
}
