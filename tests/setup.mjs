import { JSDOM } from 'jsdom';

// React DOM detects input-event support at module load, before tests create their own roots.
const dom = new JSDOM('<!doctype html><html><body></body></html>');
globalThis.window = dom.window;
globalThis.document = dom.window.document;
