import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import {
  addProject,
  getTree,
  markRead,
  removeProject,
  startMaintenanceLoop,
  stopMaintenanceLoop,
  submitAction,
  syncTree,
} from './backend/api-handlers.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = join(__dirname, 'frontend');
const SHARED_DIR = join(__dirname, 'shared');

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
};

function serveDiskAsset(absPath, contentType) {
  const body = readFileSync(absPath, 'utf-8');
  return new Response(body, {
    contentType,
    status: 200,
    headers: NO_STORE_HEADERS,
  });
}

const app = new SidecarApp();

app.page('/', () =>
  serveDiskAsset(join(FRONTEND_DIR, 'index.html'), 'text/html; charset=utf-8')
);
app.page('/styles.css', () =>
  serveDiskAsset(join(FRONTEND_DIR, 'styles.css'), 'text/css; charset=utf-8')
);
app.page('/app.js', () =>
  serveDiskAsset(join(FRONTEND_DIR, 'app.js'), 'application/javascript; charset=utf-8')
);
app.page('/shared/domain.mjs', () =>
  serveDiskAsset(join(SHARED_DIR, 'domain.mjs'), 'application/javascript; charset=utf-8')
);
app.page('/shared/prompt-builder.mjs', () =>
  serveDiskAsset(join(SHARED_DIR, 'prompt-builder.mjs'), 'application/javascript; charset=utf-8')
);

app.api('/api/tree', () => getTree(), 'GET');
app.api('/api/tree', (data) => getTree(data || {}), 'POST');
app.api('/api/sync', (data) => syncTree(data || {}), 'POST');
app.api('/api/projects/add', (data) => addProject(data || {}), 'POST');
app.api('/api/projects/remove', (data) => removeProject(data || {}), 'POST');
app.api('/api/sessions/read', (data) => markRead(data || {}), 'POST');
app.api('/api/actions', (data) => submitAction(data || {}), 'POST');

startMaintenanceLoop();

const stopLoop = () => {
  stopMaintenanceLoop();
};
process.once('SIGINT', stopLoop);
process.once('SIGTERM', stopLoop);
process.once('exit', stopLoop);

await app.run();
