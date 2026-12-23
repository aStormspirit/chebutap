import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Cell } from '@ton/core';
import { runTolkCompiler } from '@ton/tolk-js';

const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

export async function compile(file: string): Promise<Cell> {
  const result = await runTolkCompiler({
    entrypointFileName: file,
    fsReadCallback: (path) => readFileSync(join(src, path), 'utf8'),
  });
  if (result.status === 'error') throw new Error(result.message);
  if (result.stderr) console.error(result.stderr);
  return Cell.fromBase64(result.codeBoc64);
}
