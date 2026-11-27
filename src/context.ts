import type { Config } from './config.js';
import type { DB } from './db/index.js';
import type { PasswordCost } from './lib/password.js';

/** Everything a service needs, injected so tests can pin the clock and the hashing cost. */
export interface Deps {
  db: DB;
  config: Config;
  clock: () => Date;
  passwordCost?: PasswordCost;
}

export const isoNow = (deps: Pick<Deps, 'clock'>) => deps.clock().toISOString();
