import { createServer } from 'node:http';
import { createDashboardHandler } from './http.js';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
if ((process.env.SUPABASE_URL || process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)
  && !['127.0.0.1', 'localhost', '::1'].includes(host)) {
  throw new Error('The local Supabase-backed dashboard requires a loopback host.');
}

createServer(createDashboardHandler()).listen(port, host, () => {
  console.log(`Accord Maintenance is running at http://${host}:${port}`);
});
