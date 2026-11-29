import { chmod, readFile } from 'node:fs/promises';
import type {
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
} from '@earendil-works/pi-ai';
import { StorageError } from '../errors.js';
import { writeFileAtomic } from '../fs/atomic.js';

type AuthFile = Record<string, Credential>;

/**
 * pi-ai credential store backed by a JSON file with the same shape pi's own
 * CLI writes (`{ "<providerId>": { "type": "oauth" | "api_key", ... } }`), so
 * `npx @earendil-works/pi-ai login` and this CLI share one login.
 *
 * Writes are serialized in-process and atomic on disk, and OAuth refresh goes
 * through `modify` exactly as pi-ai requires. The file is chmod 0600.
 */
export class JsonFileCredentialStore implements CredentialStore {
  readonly file: string;
  #tail: Promise<void> = Promise.resolve();

  constructor(file: string) {
    this.file = file;
  }

  async read(providerId: string, options: AuthOperationOptions = {}): Promise<Credential | undefined> {
    assertNotAborted(options.signal);
    const all = await this.#load();
    return all[providerId];
  }

  async list(options: AuthOperationOptions = {}): Promise<readonly CredentialInfo[]> {
    assertNotAborted(options.signal);
    const all = await this.#load();
    return Object.entries(all).map(([providerId, credential]) => ({ providerId, type: credential.type }));
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options: AuthOperationOptions = {},
  ): Promise<Credential | undefined> {
    return this.#withLock(async () => {
      assertNotAborted(options.signal);
      const all = await this.#load();
      const current = all[providerId];
      const next = await fn(current);
      if (next === undefined) return current;
      all[providerId] = next;
      await this.#save(all);
      return next;
    });
  }

  delete(providerId: string, options: AuthOperationOptions = {}): Promise<void> {
    return this.#withLock(async () => {
      assertNotAborted(options.signal);
      const all = await this.#load();
      if (!(providerId in all)) return;
      delete all[providerId];
      await this.#save(all);
    });
  }

  async #load(): Promise<AuthFile> {
    let raw: string;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw new StorageError(
        'CREDENTIAL_READ_FAILED',
        `Cannot read credential file ${this.file}.`,
        { path: this.file },
        { cause: err },
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new StorageError(
        'CREDENTIAL_CORRUPT',
        `Credential file ${this.file} is not valid JSON. Fix or remove it deliberately; it is never treated as empty.`,
        { path: this.file },
        { cause: err },
      );
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new StorageError('CREDENTIAL_CORRUPT', `Credential file ${this.file} must contain an object.`, {
        path: this.file,
      });
    }
    return parsed as AuthFile;
  }

  async #save(all: AuthFile): Promise<void> {
    await writeFileAtomic(this.file, `${JSON.stringify(all, null, 2)}\n`);
    try {
      await chmod(this.file, 0o600);
    } catch {
      // Best effort: some filesystems do not support POSIX modes.
    }
  }

  #withLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.#tail;
    let release!: () => void;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    return previous.then(fn).finally(release);
  }
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new StorageError('CREDENTIAL_ABORTED', 'Credential operation was aborted.', {});
  }
}
