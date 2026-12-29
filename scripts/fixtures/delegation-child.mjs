/** Offline external adapter fixture. Only the parent has a live DevDoc session. */
import assert from 'node:assert/strict';

process.once('message', ({ tools, instructions }) => {
  assert.deepEqual(
    tools.map((t) => t.name),
    ['devdoc_read'],
  );
  assert.match(instructions, /Offline instructions/);
  process.send({ name: 'devdoc_read', input: { paths: ['draft/test.md'] } });
  process.once('message', ({ value }) => {
    assert.equal(value, 'offline snapshot');
    process.send({ text: 'Read ' + value }, () => process.disconnect());
  });
});
