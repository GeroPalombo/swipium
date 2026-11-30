// Shared flow discovery: list .swipium/flows/*.yaml|*.yml. Used by the workflow plan (qa_resolve_target include:["plan"]) (names > candidate
// workflows) and qa_smoke (paths > run the pack). One source so the two never disagree.

import { join, basename } from 'node:path';
import { listFilesNoFollow } from '../lib/noFollowFs.js';

export interface FlowFile {
  name: string;
  path: string;
}

/** Regular flow files only: a symlinked `.swipium/`, `flows/` or flow file is skipped, never
 *  followed (a cloned repo could link one to a file outside the project). */
export function listFlowFiles(root: string): FlowFile[] {
  const dir = join(root, '.swipium', 'flows');
  try {
    return listFilesNoFollow(root, dir)
      .filter((f) => /\.ya?ml$/i.test(f))
      .map((f) => ({ name: basename(f).replace(/\.ya?ml$/i, ''), path: join(dir, f) }));
  } catch {
    return [];
  }
}
