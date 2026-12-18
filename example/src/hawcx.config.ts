import type { HawcxInitializeConfig } from '@hawcx/react-native-sdk';

/**
 * Put your project's Config ID here before running the example (the app has no
 * form for it; it shows an error until this is set). Don't commit it.
 */
export const HAWCX_PROJECT_API_KEY = '';
export const HAWCX_BASE_URL = 'https://api.hawcx.com';
export const EXAMPLE_DEFAULT_IDENTIFIER = 'user@example.com';
export const EXAMPLE_DEFAULT_BACKEND_URL = 'http://localhost:3000/api/login';
export const EXAMPLE_REDIRECT_SCHEMES = ['hawcxexampleapp', 'com.hawcx.example'] as const;

const buildDefaultConfig = (): HawcxInitializeConfig | null => {
  const trimmedKey = HAWCX_PROJECT_API_KEY.trim();
  if (!trimmedKey) {
    return null;
  }
  const trimmedBase = HAWCX_BASE_URL.trim();
  if (!trimmedBase) {
    return null;
  }
  return {
    projectApiKey: trimmedKey,
    baseUrl: trimmedBase,
  };
};

export const DEFAULT_HAWCX_CONFIG = buildDefaultConfig();
