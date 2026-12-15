// A second OS process writing to a Dolt-backed store, for the coherence test.
// Usage: npx tsx tests/_helpers/dolt-writer-child.ts <host> <port> <database> <id> <name> <exportDir>

import { GraphKMStore } from '../../src/index.js';

const [host, port, database, id, name, exportDir] = process.argv.slice(2);
const dolt = { host, port: Number(port), user: 'root', database, commitDebounceMs: 0, connectTimeoutMs: 10000 };
const store = new GraphKMStore({ dolt, exportDir, debounceMs: 0 });
await store.open();
await store.putEntity({ id: id as never, name, entityType: 'Component' }, { skipOntologyCheck: true });
await store.close();
process.stdout.write(`wrote ${id}\n`);
