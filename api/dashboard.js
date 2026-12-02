import { createDashboardHandler } from '../dist/http.js';

const handler = createDashboardHandler({ hosted: true });

export default handler;
