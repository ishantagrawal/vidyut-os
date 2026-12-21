import os from 'node:os';
import path from 'node:path';
import { defineConfig } from '@playwright/test';

const pidFile = path.join(os.tmpdir(), `vidyut-e2e-vite-${process.pid}.pid`);
if (!process.env.VITE_E2E_PID_FILE) {
  process.env.VITE_E2E_PID_FILE = pidFile;
}

export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  reporter: 'list',
  globalTeardown: './tests/e2e-teardown.mjs',
  use: {
    baseURL: 'http://127.0.0.1:5187',
    browserName: 'chromium',
    headless: true,
    viewport: { width: 375, height: 812 }
  },
  webServer: {
    command: 'node -e "const fs=require(\'fs\'),cp=require(\'child_process\');const c=cp.spawn(process.execPath,[\'./node_modules/vite/bin/vite.js\',\'--host\',\'127.0.0.1\',\'--port\',\'5187\',\'--strictPort\'],{stdio:\'inherit\'});if(process.env.VITE_E2E_PID_FILE)fs.writeFileSync(process.env.VITE_E2E_PID_FILE,String(c.pid));c.on(\'exit\',()=>process.exit(0));"',
    url: 'http://127.0.0.1:5187',
    reuseExistingServer: !process.env.CI,
    env: {
      ...process.env,
      VITE_E2E_WEB_BYPASS: 'true',
      VITE_E2E_PID_FILE: process.env.VITE_E2E_PID_FILE
    }
  }
});
