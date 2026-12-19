/** The build's settings, checked once at start (an unset one stops the app with its name).
 *  A plain check instead of a schema keeps the schema library out of the first download. */
const ENVIRONMENTS = ["development", "production", "test"] as const;
// Dynamic access to import.meta.env would embed every VITE_* value in the bundle.
function setting(name: string, value: unknown): string {
    if (typeof value !== "string") throw new Error(`Environment variable ${name} is not set`);
    return value.trim();
}
function environment(): (typeof ENVIRONMENTS)[number] {
    const value = setting("VITE_ENVIRONMENT", import.meta.env.VITE_ENVIRONMENT);
    const known = ENVIRONMENTS.find((item) => item === value);
    if (!known) throw new Error(`Environment variable VITE_ENVIRONMENT is not one of ${ENVIRONMENTS.join(", ")}`);
    return known;
}

export const env = {
    VITE_ENVIRONMENT: environment(),
    VITE_APP_ID: setting("VITE_APP_ID", import.meta.env.VITE_APP_ID),
    VITE_REDIRECT_URL: setting("VITE_REDIRECT_URL", import.meta.env.VITE_REDIRECT_URL),
};
