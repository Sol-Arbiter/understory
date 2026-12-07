import { createHash } from "node:crypto";

/** SHA-256 of a document's raw text. Used for content revisions and snapshots. */
export function contentHash(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex");
}

/** Compact display form of a content hash (UI labels, history records). */
export function shortHash(hash: string, len = 12): string {
  return hash.slice(0, len);
}
