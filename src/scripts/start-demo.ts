import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const demoEnvironment = {
  NODE_ENV: 'development',
  FIREBASE_PROJECT_ID: 'demo-fitcore',
  FIREBASE_STORAGE_BUCKET: 'demo-fitcore.appspot.com',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
  FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
};

Object.assign(process.env, demoEnvironment);
if (process.argv.includes('--seed')) {
  execFileSync(process.execPath, [join(__dirname, 'seed-demo.js')], { stdio: 'inherit' });
}
void import('../main.js');
