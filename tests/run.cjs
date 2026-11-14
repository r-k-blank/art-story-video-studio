const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const python = process.env.ART_VIDEO_PYTHON || path.join(root, process.platform === 'win32' ? '.venv311/Scripts/python.exe' : '.venv311/bin/python');
if (!fs.existsSync(python)) throw new Error('Run setup-engine.ps1 before running the tests.');
const env = { ...process.env, PYTHONPATH: path.join(root, 'engine') };
const adapterFiles = fs.readdirSync(path.join(root, 'tests')).filter(name => name.endsWith('.test.ts')).sort().map(name => path.join('tests', name));
if (!adapterFiles.length) throw new Error('No TypeScript test files were discovered.');
const adapterTests = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...adapterFiles], { cwd: root, env, stdio: 'inherit', windowsHide: true });
if (adapterTests.error) throw adapterTests.error;
if (adapterTests.status !== 0) process.exit(adapterTests.status || 1);
const browserFiles = ['tests/browser.cjs', ...fs.readdirSync(path.join(root, 'tests')).filter(name => name.endsWith('-browser.cjs')).sort().map(name => path.join('tests', name))];
const commands = [[python, ['-m', 'unittest', 'discover', '-s', 'engine/tests', '-v']], [python, ['tests/test_studio.py']],
  [python, ['tests/test_voice_integration.py']], ...browserFiles.map(file => [process.execPath, [file]])];
for (const [command, args] of commands) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
