'use strict';

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const result = spawnSync(process.execPath, [path.join(__dirname, 'visual-checks.js')], {
  stdio: 'inherit',
  env: { ...process.env, README_SCREENSHOTS: '1' },
});

if (result.error) {
  console.error(`readme-screenshots: ${result.error.message}`);
  process.exitCode = 1;
} else {
  process.exitCode = result.status ?? 1;
}
