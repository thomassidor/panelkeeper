/** The controller's own version, reported on /healthz and the settings page. */
export const CONTROLLER_VERSION = '0.5.2';

/** Which image this is, set when it was built. `pnpm deploy:controller` checks it to see what the controller runs. */
export const CONTROLLER_BUILD = process.env.PK_BUILD || null;
