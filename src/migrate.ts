import { connect, migrate } from './db.ts';

const pool = connect();
const applied = await migrate(pool);
console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Nothing to apply.');
await pool.end();
