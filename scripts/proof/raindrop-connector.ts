import { main } from "@withmarfa/connector";
import { thumbnailFetcher } from "@withmarfa/connector/thumbnails";
import { connector as definition } from "../../connectors/raindrop/dist/definition.js";
import { stubPictures } from "./raindrop-pictures.ts";
import { isProgram } from "./program.ts";

export const connector = definition({
  thumbnail: thumbnailFetcher(stubPictures()),
});

if (isProgram(import.meta.url)) await main(connector);
