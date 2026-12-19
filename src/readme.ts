/** Loads the Readme pages shipped in the plugin's fs/ folder (Scrypted sets cwd to that folder). */

import { readFile } from 'node:fs/promises';
import path from 'node:path';

/** Reads one Markdown page from fs/. */
export function readReadme(fileName: string): Promise<string> {
    return readFile(path.join(process.cwd(), fileName), 'utf8');
}
