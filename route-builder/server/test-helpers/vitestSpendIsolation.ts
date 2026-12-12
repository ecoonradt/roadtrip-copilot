import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll } from 'vitest';

let createdTempSpendDir: string | undefined;

if (!process.env.SPEND_LEDGER_LOCAL_DIR) {
  const parentDir = process.env.SPEND_LEDGER_LOCAL_DIR_ROOT || os.tmpdir();
  fs.mkdirSync(parentDir, { recursive: true });
  createdTempSpendDir = fs.mkdtempSync(path.join(parentDir, 'worker-'));
  process.env.SPEND_LEDGER_LOCAL_DIR = createdTempSpendDir;
}

const cleanupTempSpendDir = () => {
  if (createdTempSpendDir) {
    try {
      fs.rmSync(createdTempSpendDir, { recursive: true, force: true });
    } catch {
      // Best-effort worker temp directory cleanup
    }
  }
};

afterAll(cleanupTempSpendDir);
process.once('exit', cleanupTempSpendDir);
