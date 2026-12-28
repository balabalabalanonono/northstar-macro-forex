import { copyFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const receiptName = 'PREDICTED.json';

async function exportReceipt(): Promise<void> {
  const source = resolve(process.env.MAKEFUN_BOT_DIR ?? '/bot', receiptName);
  const destination = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

  await mkdir(destination, { recursive: true });
  await copyFile(source, resolve(destination, receiptName));
}

exportReceipt().catch((failure: unknown) => {
  const reason = failure instanceof Error ? failure.message : String(failure);
  console.error(`Northstar Macro: failed to export ${receiptName}: ${reason}`);
  process.exitCode = 1;
});
