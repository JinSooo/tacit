export function windowsEnvKey(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const normalized = name.toLowerCase();
  return Object.keys(env).find(key => key.toLowerCase() === normalized);
}

export function windowsEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = windowsEnvKey(env, name);
  return key === undefined ? undefined : env[key];
}
