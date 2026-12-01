import Constants from 'expo-constants';

/** Release version, e.g. 2026.12.01-35122, or "dev" for local builds (see app.config.js). */
export const APP_VERSION = Constants.expoConfig?.version ?? 'dev';
