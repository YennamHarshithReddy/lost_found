/** Vercel serverless entry point.  Do not call app.listen() here. */
import { configuredApp } from '../src/config.js';

export default configuredApp().app;
