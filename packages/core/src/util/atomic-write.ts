import { promises as fs } from "node:fs";
import path from "node:path";

let counter = 0;

/**
 * Write a file atomically: tmp file in the same directory, fsync, rename.
 * A reader (or a crash mid-write) sees either the old or the new complete
 * file — never a truncated one. The tmp name is dot-prefixed so the OKF
 * walkers ignore it even if a crash strands one.
 */
export async function writeFileAtomic(absPath: string, content: string): Promise<void> {
  const dir = path.dirname(absPath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(absPath)}.${process.pid}.${++counter}.tmp`);
  const fh = await fs.open(tmp, "w");
  try {
    await fh.writeFile(content, "utf-8");
    await fh.sync();
    await fh.close();
  } catch (err) {
    await fh.close().catch(() => {});
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
  await fs.rename(tmp, absPath);
}
