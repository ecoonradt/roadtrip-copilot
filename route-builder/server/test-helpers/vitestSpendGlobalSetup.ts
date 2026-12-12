import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export default function setupVitestSpendSession(): () => void {
  const sessionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roadtrip-vitest-spend-'));
  process.env.SPEND_LEDGER_LOCAL_DIR_ROOT = sessionRoot;

  return () => {
    delete process.env.SPEND_LEDGER_LOCAL_DIR_ROOT;
    try {
      fs.rmSync(sessionRoot, { recursive: true, force: true });
    } catch {
      // Best-effort temp session root cleanup
    }
  };
}
