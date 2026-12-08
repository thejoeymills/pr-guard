import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(here, '..', '..');
export const DATA_DIR = join(ROOT, 'data');
export const SUPPRESSIONS_PATH = join(DATA_DIR, 'suppressions.json');
export const FEEDBACK_PATH = join(DATA_DIR, 'feedback.json');
export const WEB_DIR = join(ROOT, 'web');
