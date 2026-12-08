/** Entry point: reads configuration from the environment and starts the app. */
import { log } from './app.js';
import { configuredApp } from './config.js';

const { app, storeName } = configuredApp();

const port = Number(process.env.PORT) || 8080;
app.listen(port, () => log('INFO', `Listening on port ${port}`, { store: storeName }));
