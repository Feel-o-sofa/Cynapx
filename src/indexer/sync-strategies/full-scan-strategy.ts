import * as fs from 'fs';
import * as path from 'path';
import { GitService } from '../git-service';
import { SyncStrategy, SyncResult, FileIndexEvent } from './sync-strategy';
import { ChangeType } from '../types';
import { FileFilter } from '../../utils/file-filter';
import { toCanonical } from '../../utils/paths';

/** What the index holds now, for a scan that will replace it. */
export interface IndexedFiles {
  paths: string[];
  /** The profile's filter, which the watcher applied when it indexed them. */
  filter: FileFilter;
}

function isFile(fullPath: string): boolean {
  try {
    return fs.statSync(fullPath).isFile();
  } catch {
    return false;
  }
}

/**
 * Full-scan strategy: used when there is no usable indexed commit, or when the
 * whole index is to be rebuilt. Enumerates every file tracked by git and treats
 * each as an ADD event.
 *
 * A tracked file that is missing on disk (deleted, not committed) is left out:
 * as a parse failure it would hold the watermark back, and every start would
 * scan the whole repository again.
 *
 * The scan replaces the index, so untracked files the watcher had indexed are
 * included too; they would silently vanish otherwise. Untracked files that were
 * not indexed are not added.
 */
export class FullScanStrategy implements SyncStrategy {
  constructor(
    private readonly gitService: GitService,
    private readonly indexed?: IndexedFiles
  ) {}

  async buildEvents(projectPath: string): Promise<SyncResult | null> {
    const head = await this.gitService.getCurrentHead();
    const tracked = (await this.gitService.getAllTrackedFiles())
      .map((f) => ({ name: f, fullPath: path.resolve(projectPath, f) }))
      .filter((f) => isFile(f.fullPath));
    const untracked = await this.indexedUntrackedFiles(projectPath);
    if (tracked.length + untracked.length === 0) return null;

    // O-2: resolve every file's latest commit in a single `git log --name-only`
    // pass instead of one `git log` subprocess per file (previously near-serial
    // due to simple-git's default concurrency of 5).
    const latestCommits = await this.gitService.getLatestCommitsForFiles();

    const events: FileIndexEvent[] = tracked.map((f) => {
      // git prints repo-relative paths; the latest-commit map is keyed the same way.
      const commit = latestCommits.get(f.name) ?? head;
      return { event: 'ADD' as ChangeType, file_path: f.fullPath, commit };
    });
    // The label the watcher gives a file whose content is in no commit.
    for (const fullPath of untracked) {
      events.push({ event: 'ADD', file_path: fullPath, commit: 'watcher-change' });
    }

    return { events, head };
  }

  private async indexedUntrackedFiles(projectPath: string): Promise<string[]> {
    if (!this.indexed || this.indexed.paths.length === 0) return [];
    const { filter } = this.indexed;
    const inIndex = new Set(this.indexed.paths.map(toCanonical));
    return (await this.gitService.getUntrackedFiles())
      .map((f) => path.resolve(projectPath, f))
      .filter((f) => inIndex.has(toCanonical(f)) && isFile(f) && !filter.shouldIgnoreFile(f));
  }
}
