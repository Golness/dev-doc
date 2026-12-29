/** Stdio entry point for one local MCP client. No plugin state or model configuration. */
import { connect } from 'node:net';

const endpoint = process.env.DEVDOC_MCP;
delete process.env.DEVDOC_MCP;
if (!endpoint || !/^[0-9a-f]{64}:./.test(endpoint)) {
  process.exitCode = 1;
} else {
  const socket = connect(endpoint.slice(65));
  const stop = () => {
    process.stdin.unpipe(socket);
    process.stdin.destroy();
    socket.destroy();
  };
  socket.on('error', stop).on('close', stop);
  process.stdin.on('error', stop);
  process.stdout.on('error', stop);
  socket.on('connect', () => {
    socket.write(JSON.stringify({ ticket: endpoint.slice(0, 64) }) + '\n');
    socket.pipe(process.stdout);
    process.stdin.pipe(socket);
  });
}
