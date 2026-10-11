import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { packagePortal } from '../src/portal/package.js';

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const options: { sourceDir?: string; destinationDir?: string } = {};
    const args = process.argv.slice(2);
    for (let index = 0; index < args.length; index += 2) {
      const value = args[index + 1];
      if (!value || value.startsWith('--')) throw new Error('Expected --source <directory> or --destination <private directory>');
      if (args[index] === '--source' && options.sourceDir === undefined) options.sourceDir = value;
      else if (args[index] === '--destination' && options.destinationDir === undefined) options.destinationDir = value;
      else throw new Error('Unknown or repeated packaging option');
    }
    const packaged = await packagePortal(options);
    console.log(JSON.stringify({
      root: packaged.root,
      manifestSha256: packaged.manifestSha256,
      sourceCommit: packaged.manifest.source.commit,
      files: packaged.manifest.files.length,
      private: true,
    }, null, 2));
  } catch (error) {
    console.error('Portal packaging failed:', error instanceof Error ? error.message : 'Unknown packaging failure');
    process.exitCode = 1;
  }
}
