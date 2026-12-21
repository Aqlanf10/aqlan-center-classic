type Env = Record<string, string | undefined>;
export function isClassicTrial(env: Env): boolean;
export function recoveryTargetKey(url: string, ca?: string): string;
export function authorizeSelection<T extends object>(env: Env, state: T): T & { approved: true; selection: string };
export function selectedEnvironment(env: Env): Promise<Record<string, string> | null>;
