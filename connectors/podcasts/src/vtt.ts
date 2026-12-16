const maxCueSeconds = 7;
const maxCueChars = 200;

interface Cue {
  start: number;
  end: number;
  speaker?: string;
  text: string;
}

const stamp = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/;

function seconds(value: string): number | undefined {
  const parts = stamp.exec(value.trim());
  if (parts === null) return undefined;
  const [, hours = "0", minutes = "0", whole = "0", fraction = "0"] = parts;
  return (
    Number(hours) * 3600 +
    Number(minutes) * 60 +
    Number(whole) +
    Number(fraction.padEnd(3, "0")) / 1000
  );
}

const two = (value: number): string => String(value).padStart(2, "0");

function timestamp(total: number): string {
  const millis = Math.round(total * 1000);
  const whole = Math.floor(millis / 1000);
  return `${two(Math.floor(whole / 3600))}:${two(Math.floor(whole / 60) % 60)}:${two(whole % 60)}.${String(millis % 1000).padStart(3, "0")}`;
}

// A speaker as the common vendors label a line: `SPEAKER_00: `, `Speaker 1: ` or `[Name]: `.
const labelled = /^(?:\[([^\]\n]{1,60})\]|(speaker[ _]?\w{1,10})):\s*/i;

function speakerOf(text: string): Pick<Cue, "speaker" | "text"> {
  const voice = /^<v(?:\.[^\s>]*)?\s+([^>]+)>/.exec(text);
  if (voice !== null) {
    return {
      speaker: voice[1]?.trim() ?? "",
      text: text.slice(voice[0].length),
    };
  }
  const found = labelled.exec(text);
  if (found === null) return { text };
  return {
    speaker: found[1] ?? found[2] ?? "",
    text: text.slice(found[0].length),
  };
}

function cuesOf(text: string): Cue[] {
  const cues: Cue[] = [];
  for (const block of text.split(/\r?\n[ \t]*\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const at = lines.findIndex((line) => line.includes("-->"));
    if (at === -1 || at > 1) continue;
    const [from = "", rest = ""] = (lines[at] ?? "").split("-->");
    const start = seconds(from);
    const end = seconds(rest.trim().split(/\s+/)[0] ?? "");
    if (start === undefined || end === undefined) continue;
    const body = lines
      .slice(at + 1)
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .join("\n");
    const { speaker, text: said } = speakerOf(body);
    if (said.trim() === "") continue;
    cues.push({
      start,
      end: Math.max(start, end),
      ...(speaker !== undefined && speaker !== "" && { speaker }),
      text: said.trim(),
    });
  }
  return cues;
}

const escaped = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;");

const sentenceEnd = /[.!?…]["')\]”’]*$/;

// Word-level JSON joined into cues: by speaker, ending at a sentence end, after 7 seconds or at 200 characters.
function cuesFromJson(value: unknown): Cue[] {
  const list = (value as { segments?: unknown } | null)?.segments;
  if (!Array.isArray(list)) return [];
  const cues: Cue[] = [];
  let open: Cue | undefined;
  for (const segment of list as unknown[]) {
    if (typeof segment !== "object" || segment === null) continue;
    const { speaker, startTime, endTime, body } = segment as Record<
      string,
      unknown
    >;
    if (
      typeof body !== "string" ||
      typeof startTime !== "number" ||
      !Number.isFinite(startTime) ||
      startTime < 0
    )
      continue;
    const word = escaped(body.trim());
    if (word === "") continue;
    const who =
      typeof speaker === "string" && speaker.trim() !== ""
        ? speaker.trim().replace(/[<>&\n]/g, " ")
        : undefined;
    const end =
      typeof endTime === "number" && endTime >= startTime ? endTime : startTime;
    if (
      open !== undefined &&
      (open.speaker !== who ||
        end - open.start > maxCueSeconds ||
        open.text.length + 1 + word.length > maxCueChars)
    ) {
      cues.push(open);
      open = undefined;
    }
    if (open === undefined) {
      open = {
        start: startTime,
        end,
        ...(who !== undefined && { speaker: who }),
        text: word,
      };
    } else {
      open.end = end;
      open.text = `${open.text} ${word}`;
    }
    if (sentenceEnd.test(word)) {
      cues.push(open);
      open = undefined;
    }
  }
  if (open !== undefined) cues.push(open);
  return cues;
}

/**
 * Reads a transcript as it arrived, whatever type it was served as, and
 * writes it as WebVTT. The format is told from the bytes: JSON with segments,
 * else cues with `-->` lines, which WebVTT and SRT share.
 */
export function toWebVtt(bytes: Uint8Array): string | undefined {
  const text = Buffer.from(bytes)
    .toString("utf8")
    .replace(/^\uFEFF/, "");
  let cues: Cue[];
  if (/^\s*[{[]/.test(text)) {
    try {
      cues = cuesFromJson(JSON.parse(text));
    } catch {
      return undefined;
    }
  } else cues = cuesOf(text);
  if (cues.length === 0) return undefined;
  return `WEBVTT\n\n${cues
    .map(
      ({ start, end, speaker, text: said }) =>
        `${timestamp(start)} --> ${timestamp(end)}\n${speaker === undefined ? "" : `<v ${speaker}>`}${said}`,
    )
    .join("\n\n")}\n`;
}
