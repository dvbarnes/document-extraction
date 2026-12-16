// The dev server proxies /api to the backend (see vite.config.ts). In other
// environments set VITE_API_BASE_URL to the API's origin.
export const API_BASE_URL: string = import.meta.env.VITE_API_BASE_URL ?? ''
