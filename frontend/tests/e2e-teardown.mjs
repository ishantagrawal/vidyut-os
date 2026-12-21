import fs from 'node:fs';

export default async function globalTeardown() {
  const pidFile = process.env.VITE_E2E_PID_FILE;
  if (!pidFile || !fs.existsSync(pidFile)) return;
  try {
    const raw = fs.readFileSync(pidFile, 'utf8').trim();
    const pid = Number(raw);
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid);
      } catch {
        // Process already exited.
      }
    }
  } finally {
    try {
      fs.unlinkSync(pidFile);
    } catch {
      // Ignore cleanup errors.
    }
  }
}
