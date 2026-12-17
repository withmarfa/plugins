import type { Entry, TypeDefinition } from "@withmarfa/connector";
import type { Folder, Recording } from "./library.js";
import folderDefinition from "./apple.voice_memos.folder.json" with { type: "json" };
import recordingDefinition from "./apple.voice_memos.recording.json" with { type: "json" };

export const recordingType = recordingDefinition as TypeDefinition;
export const folderType = folderDefinition as TypeDefinition;
export const inCollection = "in-collection";

export const untitledRecording = "Untitled recording";

export const recordingKey = (id: string): string => `recording:${id}`;
export const folderKey = (id: string): string => `folder:${id}`;

// Whether a recording's body is the one Marfa already holds, since an entry
// without a body clears it.
export const keepsBody = (recording: Recording): boolean =>
  recording.transcriptState === "unknown" ||
  recording.transcriptState === "unreadable";

// `kept` is the body Marfa holds for the recording.
export function recordingEntry(
  recording: Recording,
  folders: ReadonlyMap<string, Folder>,
  kept: string | undefined,
): Entry {
  const body = keepsBody(recording)
    ? (kept ?? null)
    : recording.transcriptState === "present"
      ? recording.transcript
      : null;
  const folder =
    recording.folder === null ? undefined : folders.get(recording.folder);
  return {
    source_id: recordingKey(recording.id),
    properties: {
      recording_id: recording.id,
      title: recording.title === "" ? untitledRecording : recording.title,
      body: body === "" ? null : body,
      recorded_at: recording.recorded,
      duration_seconds: recording.duration,
      folder_id: recording.folder,
      folder: folder?.name ?? null,
      transcript_state: recording.transcriptState,
      transcript_language: recording.locale,
    },
    ...(recording.recorded !== null && { occurred_at: recording.recorded }),
    ...(recording.changed !== null && { changed_at: recording.changed }),
    // An entry without `favorite` leaves it as it is, so an older bridge that
    // does not say never strips a favorite a person set in Marfa.
    ...(recording.favorite !== undefined && { favorite: recording.favorite }),
    connections: {
      [inCollection]:
        folder === undefined ? [] : [{ type: folderType.id, id: folder.id }],
    },
  };
}

export function folderEntry(folder: Folder): Entry {
  return {
    source_id: folderKey(folder.id),
    properties: { folder_id: folder.id, title: folder.name },
  };
}
