import { REMOTE_NAME } from 'remote1/Module';
// Used only as a type, so the TypeScript transform drops this import.
import { Label } from 'typesOnly/Module';

const label: Label = REMOTE_NAME;

console.log(label, import.meta.glob('./lazy.js', { eager: true }));
